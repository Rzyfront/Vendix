import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { environment } from '../../../../../../../environments/environment';
import { IcaService } from './ica.service';

describe('IcaService (store) — RQ5.1 absolute apiUrl', () => {
  let service: IcaService;
  let http: HttpTestingController;
  const base = `${environment.apiUrl}/store/taxes/ica`;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(IcaService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('getRates uses environment.apiUrl and forwards search and pagination', () => {
    service.getRates({ search: 'bogo', page: 2, limit: 20 }).subscribe();
    const req = http.expectOne((r) => r.url === `${base}/rates`);
    expect(req.request.method).toBe('GET');
    expect(req.request.params.get('search')).toBe('bogo');
    expect(req.request.params.get('page')).toBe('2');
    expect(req.request.params.get('limit')).toBe('20');
    req.flush({ data: [] });
  });

  it('resolveStoreRate uses environment.apiUrl', () => {
    service.resolveStoreRate().subscribe();
    const req = http.expectOne(`${base}/resolve`);
    expect(req.request.method).toBe('GET');
    req.flush({ data: null });
  });

  it('calculateIca uses environment.apiUrl', () => {
    service
      .calculateIca({ amount: 1000, municipality_code: '11001' })
      .subscribe();
    const req = http.expectOne(`${base}/calculate`);
    expect(req.request.method).toBe('POST');
    req.flush({ data: {} });
  });

  it('getReport uses environment.apiUrl and sends the period', () => {
    service.getReport('2026-B1').subscribe();
    const req = http.expectOne((r) => r.url === `${base}/report`);
    expect(req.request.method).toBe('GET');
    expect(req.request.params.get('period')).toBe('2026-B1');
    req.flush({ data: {} });
  });
});
