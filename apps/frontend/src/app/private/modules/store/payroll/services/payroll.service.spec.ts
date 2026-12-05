import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { PayrollService } from './payroll.service';

describe('PayrollService PDF downloads (FQ3 · TQ3.3)', () => {
  let service: PayrollService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(PayrollService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('paystub arrives as a PDF Blob from the file route, not the JSON url route', () => {
    let result: Blob | undefined;
    service.getPayslip(5).subscribe((blob) => (result = blob));
    const req = http.expectOne((r) => r.url.endsWith('/store/payroll/items/5/payslip/pdf'));
    expect(req.request.responseType).toBe('blob');
    req.flush(new Blob(['%PDF-1.3'], { type: 'application/pdf' }));
    expect(result instanceof Blob).toBeTrue();
    expect(result!.type).toBe('application/pdf');
  });

  it('settlement voucher arrives as a PDF Blob', () => {
    let result: Blob | undefined;
    service.getSettlementPayslip(9).subscribe((blob) => (result = blob));
    const req = http.expectOne((r) => r.url.endsWith('/store/payroll/settlements/9/payslip/pdf'));
    expect(req.request.responseType).toBe('blob');
    req.flush(new Blob(['%PDF-1.3'], { type: 'application/pdf' }));
    expect(result!.type).toBe('application/pdf');
  });
});
