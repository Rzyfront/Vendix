import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { environment } from '../../../../../../environments/environment';
import { WithholdingTaxService } from './withholding-tax.service';

describe('WithholdingTaxService (store) — RQ5.1 absolute apiUrl', () => {
  let service: WithholdingTaxService;
  let http: HttpTestingController;
  const base = `${environment.apiUrl}/store/withholding-tax`;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(WithholdingTaxService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  const expectCall = (method: string, url: string) => {
    const req = http.expectOne(url);
    expect(req.request.method).toBe(method);
    req.flush({ data: [] });
  };

  it('prefixes every call with environment.apiUrl', () => {
    service.getConcepts().subscribe();
    expectCall('GET', `${base}/concepts`);

    service.createConcept({} as never).subscribe();
    expectCall('POST', `${base}/concepts`);

    service.updateConcept(4, {}).subscribe();
    expectCall('PUT', `${base}/concepts/4`);

    service.deleteConcept(4).subscribe();
    expectCall('DELETE', `${base}/concepts/4`);

    service.getUvtValues().subscribe();
    expectCall('GET', `${base}/uvt-values`);

    service.createUvtValue({ year: 2026, value_cop: 52374 }).subscribe();
    expectCall('POST', `${base}/uvt-values`);

    service.inheritUvtValue(2026).subscribe();
    expectCall('DELETE', `${base}/uvt-values/2026`);

    service.calculateWithholding({}).subscribe();
    expectCall('POST', `${base}/calculate`);

    service.getStats().subscribe();
    expectCall('GET', `${base}/stats`);

    service.getCalculations({ page: 2 }).subscribe();
    const req = http.expectOne(`${base}/calculations?page=2`);
    expect(req.request.method).toBe('GET');
    req.flush({ data: [] });

    service.getCertificate(7, 2026).subscribe();
    const cert = http.expectOne(`${base}/certificates/7?year=2026`);
    cert.flush({ data: {} });

    service.getEmployeeCertificate(8, 2026).subscribe();
    http.expectOne(`${base}/certificates/employee/8?year=2026`).flush({});

    service.getSufferedCertificate('customer', 9, 2026).subscribe();
    http
      .expectOne(`${base}/certificates/suffered/customer/9?year=2026`)
      .flush({});
  });
});
