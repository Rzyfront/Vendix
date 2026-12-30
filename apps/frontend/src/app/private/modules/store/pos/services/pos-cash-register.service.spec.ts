import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { PosCashRegisterService } from './pos-cash-register.service';
import { ReportsDataService } from '../../reports/services/reports-data.service';

// QUI-992 — resolveRegisterId: open session > stored value > null.
describe('PosCashRegisterService.resolveRegisterId', () => {
  let service: PosCashRegisterService;
  let http: HttpTestingController;
  const KEY = 'pos_register_id';
  let originalRegister: string | null;

  beforeEach(() => {
    originalRegister = localStorage.getItem(KEY);
    localStorage.removeItem(KEY);
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: ReportsDataService,
          useValue: jasmine.createSpyObj('ReportsDataService', ['clearCache']),
        },
      ],
    });
    service = TestBed.inject(PosCashRegisterService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    if (originalRegister === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, originalRegister);
  });

  it('the open session wins over storage and rewrites the stored key', async () => {
    localStorage.setItem(KEY, 'STALE');
    const result = service.resolveRegisterId();
    http
      .expectOne((r) => r.url.endsWith('/sessions/active'))
      .flush({
        data: {
          id: 1,
          cash_register_id: 7,
          status: 'open',
          register: { id: 7, code: 'CAJA-7' },
        },
      });
    expect(await result).toBe('CAJA-7');
    expect(localStorage.getItem(KEY)).toBe('CAJA-7');
  });

  it('uses the stored value when there is no session', async () => {
    localStorage.setItem(KEY, 'POS-01');
    const result = service.resolveRegisterId();
    http
      .expectOne((r) => r.url.endsWith('/sessions/active'))
      .flush({ data: null });
    expect(await result).toBe('POS-01');
  });

  it('returns null when there is neither session nor stored value', async () => {
    const result = service.resolveRegisterId();
    http
      .expectOne((r) => r.url.endsWith('/sessions/active'))
      .flush({ data: null });
    expect(await result).toBeNull();
  });
});

// QUI-543 — the cash-sessions report keeps a 5 min cache; every successful
// write that changes a cash session must drop it so the report is fresh.
describe('PosCashRegisterService cash-sessions report invalidation', () => {
  let service: PosCashRegisterService;
  let http: HttpTestingController;
  let reportsData: jasmine.SpyObj<ReportsDataService>;

  beforeEach(() => {
    reportsData = jasmine.createSpyObj('ReportsDataService', ['clearCache']);
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: ReportsDataService, useValue: reportsData },
      ],
    });
    service = TestBed.inject(PosCashRegisterService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  const ignoreErrors = { error: () => undefined };

  const cases: Array<[string, () => unknown, string]> = [
    [
      'openSession',
      () => service.openSession(7, 1000).subscribe(ignoreErrors),
      '/sessions/open',
    ],
    [
      'closeSession',
      () => service.closeSession(5, 900).subscribe(ignoreErrors),
      '/sessions/5/close',
    ],
    [
      'suspendSession',
      () => service.suspendSession(5).subscribe(ignoreErrors),
      '/sessions/5/suspend',
    ],
    [
      'addMovement',
      () =>
        service
          .addMovement(5, { type: 'cash_out', amount: 100, notes: 'retiro' })
          .subscribe(ignoreErrors),
      '/sessions/5/movements',
    ],
  ];

  for (const [name, call, url] of cases) {
    it(`${name} clears the cash-sessions report cache on success`, () => {
      call();
      expect(reportsData.clearCache).not.toHaveBeenCalled();
      http.expectOne((r) => r.url.endsWith(url)).flush({ data: { id: 5 } });
      expect(reportsData.clearCache).toHaveBeenCalledOnceWith('cash-sessions');
    });

    it(`${name} keeps the cache when the request fails`, () => {
      call();
      http
        .expectOne((r) => r.url.endsWith(url))
        .flush(
          { message: 'boom' },
          { status: 500, statusText: 'Server Error' },
        );
      expect(reportsData.clearCache).not.toHaveBeenCalled();
    });
  }
});

// QUI-1509 — los selectores siguen pidiendo solo las activas.
describe('PosCashRegisterService.getCashRegisters', () => {
  it('pide las desactivadas solo cuando se lo dicen', () => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: ReportsDataService,
          useValue: jasmine.createSpyObj('ReportsDataService', ['clearCache']),
        },
      ],
    });
    const service = TestBed.inject(PosCashRegisterService);
    const http = TestBed.inject(HttpTestingController);
    const list = () => http.expectOne((r) => r.url.endsWith('/store/cash-registers'));

    service.getCashRegisters().subscribe();
    expect(list().request.params.keys()).toEqual([]);
    service.getCashRegisters({ include_inactive: true }).subscribe();
    expect(list().request.params.get('include_inactive')).toBe('true');
  });
});
