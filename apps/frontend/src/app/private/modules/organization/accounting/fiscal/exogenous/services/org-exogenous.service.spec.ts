import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { environment } from '../../../../../../../../environments/environment';
import { OrgExogenousService } from './org-exogenous.service';

describe('OrgExogenousService — apiUrl y descargas', () => {
  let service: OrgExogenousService;
  let http: HttpTestingController;
  const base = `${environment.apiUrl}/organization/exogenous`;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(OrgExogenousService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('getReports usa environment.apiUrl', () => {
    service.getReports({ store_id: 3 }).subscribe();
    const req = http.expectOne((r) => r.url === `${base}/reports`);
    expect(req.request.method).toBe('GET');
    expect(req.request.params.get('store_id')).toBe('3');
    req.flush({ data: [] });
  });

  it('downloadReport pide la URL de descarga del TXT con el alcance', () => {
    let url: string | undefined;
    service.downloadReport(7, { store_id: 3 }).subscribe((r) => (url = r.data.download_url));
    const req = http.expectOne((r) => r.url === `${base}/reports/7/download`);
    expect(req.request.method).toBe('GET');
    expect(req.request.params.get('store_id')).toBe('3');
    req.flush({ data: { download_url: 'https://files/x.txt' } });
    expect(url).toBe('https://files/x.txt');
  });

  it('downloadAuxiliary pide el XLSX como blob', () => {
    let blob: Blob | undefined;
    service.downloadAuxiliary(2026).subscribe((b) => (blob = b));
    const req = http.expectOne((r) => r.url === `${base}/auxiliary/2026/download`);
    expect(req.request.method).toBe('GET');
    expect(req.request.responseType).toBe('blob');
    req.flush(new Blob(['x']));
    expect(blob instanceof Blob).toBeTrue();
  });

  it('submitReport usa POST con apiUrl', () => {
    service.submitReport(9).subscribe();
    const req = http.expectOne((r) => r.url === `${base}/reports/9/submit`);
    expect(req.request.method).toBe('POST');
    req.flush({ data: {} });
  });
});
