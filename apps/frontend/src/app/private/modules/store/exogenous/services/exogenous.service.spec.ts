import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { environment } from '../../../../../../environments/environment';
import { ExogenousService } from './exogenous.service';

describe('ExogenousService (store) — RQ5.1 absolute apiUrl', () => {
  let service: ExogenousService;
  let http: HttpTestingController;
  const base = `${environment.apiUrl}/store/exogenous`;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(ExogenousService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  const expectCall = (method: string, url: string, body: object = {}) => {
    const req = http.expectOne((r) => r.url === url);
    expect(req.request.method).toBe(method);
    req.flush(body);
  };

  it('prefixes every call with environment.apiUrl', () => {
    service.getReports().subscribe();
    expectCall('GET', `${base}/reports`);

    service.generateReport({ fiscal_year: 2026, format_code: '1001' }).subscribe();
    expectCall('POST', `${base}/reports/generate`);

    service.getReport(3).subscribe();
    expectCall('GET', `${base}/reports/3`);

    service.getReportLines(3).subscribe();
    expectCall('GET', `${base}/reports/3/lines`);

    service.submitReport(3).subscribe();
    expectCall('POST', `${base}/reports/3/submit`);

    service.downloadReport(3).subscribe();
    expectCall('GET', `${base}/reports/3/download`);

    service.validateYear(2026).subscribe();
    expectCall('GET', `${base}/validate/2026`);

    service.getStats(2026).subscribe();
    expectCall('GET', `${base}/stats/2026`);
  });

  it('downloads the third-party auxiliary as a blob from the apiUrl', () => {
    let result: Blob | undefined;
    service.downloadAuxiliary(2026).subscribe((b) => (result = b));
    const req = http.expectOne(`${base}/auxiliary/2026/download`);
    expect(req.request.method).toBe('GET');
    expect(req.request.responseType).toBe('blob');
    req.flush(new Blob(['x']));
    expect(result instanceof Blob).toBeTrue();
  });
});
