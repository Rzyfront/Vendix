import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { environment } from '../../../../../../environments/environment';
import { provideOrgPayrollApi } from './org-payroll-api';
import { OrgPayrollOpsService } from './org-payroll-ops.service';

/** F7b · F7-R14, F7-R17: the organization payroll API rail. */
describe('OrgPayrollOpsService (F7b)', () => {
  let service: OrgPayrollOpsService;
  let http: HttpTestingController;
  const base = `${environment.apiUrl}/organization/payroll`;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        ...provideOrgPayrollApi(),
      ],
    });
    service = TestBed.inject(OrgPayrollOpsService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('lists employees on the organization rail and filters by establishment', () => {
    service.listEmployees({ store_id: 7, search: '', status: undefined }).subscribe();
    const req = http.expectOne((r) => r.url === `${base}/employees`);
    expect(req.request.method).toBe('GET');
    expect(req.request.params.get('store_id')).toBe('7');
    expect(req.request.params.has('search')).toBeFalse();
    req.flush({ success: true, data: [] });
  });

  it('creates an employee with its primary store', () => {
    service.createEmployee({ primary_store_id: 2 } as never).subscribe();
    const req = http.expectOne(`${base}/employees`);
    expect(req.request.method).toBe('POST');
    expect(req.request.body.primary_store_id).toBe(2);
    req.flush({ success: true, data: {} });
  });

  it('assigns the primary store with a PATCH', () => {
    service.assignPrimaryStore(5, 9).subscribe();
    const req = http.expectOne(`${base}/employees/5`);
    expect(req.request.method).toBe('PATCH');
    expect(req.request.body).toEqual({ primary_store_id: 9 });
    req.flush({ success: true, data: {} });
  });

  it('runs actions as POST on the organization rail; transmitting is `send`', () => {
    service.runAction(4, 'calculate').subscribe();
    http.expectOne(`${base}/runs/4/calculate`).flush({ success: true, data: {} });
    service.runAction(4, 'mark-paid').subscribe();
    const paid = http.expectOne(`${base}/runs/4/mark-paid`);
    expect(paid.request.method).toBe('POST');
    paid.flush({ success: true, data: {} });
    service.sendRun(4).subscribe();
    const send = http.expectOne(`${base}/runs/4/send`);
    expect(send.request.method).toBe('POST');
    send.flush({ success: true, data: {} });
  });

  it('QUI-1144: lists the runs pending withholding regularization, filtered by establishment', () => {
    service.listWithholdingsPending({ store_id: 3 }).subscribe();
    const req = http.expectOne((r) => r.url === `${base}/runs/withholdings-pending`);
    expect(req.request.method).toBe('GET');
    expect(req.request.params.get('store_id')).toBe('3');
    req.flush({ success: true, data: [] });

    service.listWithholdingsPending().subscribe();
    const all = http.expectOne((r) => r.url === `${base}/runs/withholdings-pending`);
    expect(all.request.params.has('store_id')).toBeFalse();
    all.flush({ success: true, data: [] });
  });

  it('QUI-1144: regularizes a run with an optional note as a POST on the organization rail', () => {
    service.regularizeWithholdings(8, '  revisado con el contador ').subscribe();
    const req = http.expectOne(`${base}/runs/8/regularize-withholdings`);
    expect(req.request.method).toBe('POST');
    expect(req.request.body).toEqual({ note: 'revisado con el contador' });
    req.flush({ success: true, data: {} });

    service.regularizeWithholdings(8, '   ').subscribe();
    const empty = http.expectOne(`${base}/runs/8/regularize-withholdings`);
    expect(empty.request.body).toEqual({});
    empty.flush({ success: true, data: {} });
  });
});
