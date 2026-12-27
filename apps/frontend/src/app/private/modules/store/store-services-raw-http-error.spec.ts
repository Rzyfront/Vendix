import { Type, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { Observable } from 'rxjs';

import { environment } from '../../../../environments/environment';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { extractApiError } from '../../../shared/utils/http-error.util';
import { FleetService } from './fleet/services/fleet.service';
import { TransfersService } from './inventory/transfers/services/transfers.service';
import { QuotationsService } from './quotations/services/quotations.service';

/**
 * QUI-573: a store service must re-throw the raw `HttpErrorResponse` so the
 * component can read the backend `error_code`, `status` and business message.
 * Before the fix these services wrapped it in `new Error(msg)`, which dropped
 * `error_code`/`status` and, without a backend message, surfaced Angular's
 * transport text ("Http failure response for …: 409 Conflict").
 */
interface RawErrorCase {
  name: string;
  service: Type<unknown>;
  method: string;
  url: string;
  call: (service: any) => Observable<unknown>;
}

const CASES: RawErrorCase[] = [
  {
    name: 'FleetService.create',
    service: FleetService,
    method: 'POST',
    url: 'store/vehicles',
    call: (s: FleetService) => s.create({ plate: 'ABC123' } as any),
  },
  {
    name: 'FleetService.list',
    service: FleetService,
    method: 'GET',
    url: 'store/vehicles?',
    call: (s: FleetService) => s.list(),
  },
  {
    name: 'TransfersService.receive',
    service: TransfersService,
    method: 'POST',
    url: 'store/stock-transfers/9/receive',
    call: (s: TransfersService) => s.receive(9, { items: [] }),
  },
  {
    name: 'TransfersService.getStats',
    service: TransfersService,
    method: 'GET',
    url: 'store/stock-transfers/stats',
    call: (s: TransfersService) => s.getStats(),
  },
  {
    name: 'QuotationsService.convertToOrder',
    service: QuotationsService,
    method: 'POST',
    url: 'store/quotations/4/convert',
    call: (s: QuotationsService) => s.convertToOrder(4),
  },
  {
    name: 'QuotationsService.getQuotationStats',
    service: QuotationsService,
    method: 'GET',
    url: 'store/quotations/stats',
    call: (s: QuotationsService) => s.getQuotationStats(),
  },
];

describe('QUI-573 · store services re-throw the raw HttpErrorResponse', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        // Unique store id per test: stats caches are module-level.
        {
          provide: AuthFacade,
          useValue: { userStore: () => ({ id: Math.random() }) },
        },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    spyOn(console, 'error');
  });

  afterEach(() => http.verify());

  for (const c of CASES) {
    it(`${c.name} keeps error_code, status and the business message`, () => {
      let received: unknown;
      c.call(TestBed.inject(c.service)).subscribe({
        error: (err) => (received = err),
      });

      const req = http.expectOne((r) =>
        r.url.startsWith(`${environment.apiUrl}/${c.url}`),
      );
      expect(req.request.method).toBe(c.method);
      req.flush(
        {
          statusCode: 409,
          error_code: 'TEST_CONFLICT_001',
          message: 'Stock insuficiente para Café: requiere 10, disponible 8.',
        },
        { status: 409, statusText: 'Conflict' },
      );

      expect(received).toEqual(jasmine.any(HttpErrorResponse));
      expect(extractApiError(received)).toEqual({
        code: 'TEST_CONFLICT_001',
        message: 'Stock insuficiente para Café: requiere 10, disponible 8.',
        status: 409,
      });
    });

    it(`${c.name} never surfaces Angular transport text when the backend sends no message`, () => {
      let received: unknown;
      c.call(TestBed.inject(c.service)).subscribe({
        error: (err) => (received = err),
      });

      http
        .expectOne((r) => r.url.startsWith(`${environment.apiUrl}/${c.url}`))
        .flush(null, { status: 500, statusText: 'Internal Server Error' });

      const info = extractApiError(received);
      expect(info.status).toBe(500);
      expect(info.message).toBeUndefined();
    });
  }
});
