import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { AuthFacade } from '../../core/store/auth/auth.facade';
import { resetStoreScopedCaches } from '../../core/utils/store-scoped-cache';
import { AccountingService } from '../../private/modules/store/accounting/services/accounting.service';
import { invalidateAccountMappingCache } from '../utils/account-mapping-cache';
import type { MappingRowLike } from '../utils/account-mapping-defaults.util';
import { AccountMappingDefaultsService } from './account-mapping-defaults.service';

/**
 * QUI-1238 — Como contador, al pasar entre categorías de producto, gasto y
 * activo, Mapeos se pide una sola vez por tienda; si guardo Mapeos, la
 * siguiente pantalla ya muestra la cuenta nueva.
 */
describe('AccountMappingDefaultsService · caché por tienda (QUI-1238)', () => {
  let service: AccountMappingDefaultsService;
  let accounting: AccountingService;
  let http: HttpTestingController;
  let store: { id: number } | null;

  const isRows = (r: { url: string; method: string }) =>
    r.method === 'GET' && r.url.endsWith('/store/accounting/account-mappings');
  const isChart = (r: { url: string; method: string }) =>
    r.method === 'GET' && r.url.endsWith('/store/accounting/chart-of-accounts');
  const row = (code: string) => ({ data: [{ mapping_key: 'k', account_code: code }] });

  function read(): { code?: string | null; count: number } {
    const out: { code?: string | null; count: number } = { count: -1 };
    service.storeRows().subscribe((rows: MappingRowLike[]) => {
      out.code = rows[0]?.account_code;
      out.count = rows.length;
    });
    return out;
  }

  beforeEach(() => {
    invalidateAccountMappingCache();
    store = { id: 1 };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: AuthFacade, useValue: { userStore: () => store } },
      ],
    });
    service = TestBed.inject(AccountMappingDefaultsService);
    accounting = TestBed.inject(AccountingService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it('varias pantallas de la misma tienda comparten una petición', () => {
    const first = read();
    const second = read();
    http.expectOne(isRows).flush(row('413505'));
    expect([first.code, second.code, read().code]).toEqual(['413505', '413505', '413505']);
  });

  it('otra tienda nunca recibe las filas de la anterior', () => {
    read();
    http.expectOne(isRows).flush(row('413505'));
    store = { id: 2 };
    const other = read();
    http.expectOne(isRows).flush(row('412095'));
    expect(other.code).toBe('412095');
  });

  it('guardar o restablecer Mapeos y tocar el plan de cuentas vuelve a pedir', () => {
    const writes = [
      () => accounting.updateAccountMappings({ mappings: [] }),
      () => accounting.resetAccountMappings(),
      () => accounting.updateAccount(5, {}),
      () => accounting.deleteAccount(5),
    ];
    read();
    http.expectOne(isRows).flush(row('413505'));
    for (const write of writes) {
      write().subscribe();
      http.expectOne((r) => r.method !== 'GET').flush({ data: null });
      const after = read();
      http.expectOne(isRows).flush(row('413510'));
      expect(after.code).toBe('413510');
    }
  });

  it('una lectura en vuelo al guardar no deja la cuenta vieja en caché', () => {
    read();
    const inFlight = http.expectOne(isRows);
    accounting.updateAccountMappings({ mappings: [] }).subscribe();
    http.expectOne((r) => r.method === 'PUT').flush({ data: null });
    inFlight.flush(row('413505'));
    const after = read();
    http.expectOne(isRows).flush(row('413510'));
    expect(after.code).toBe('413510');
  });

  it('un error da lista vacía y no queda guardado', () => {
    const failed = read();
    http.expectOne(isRows).flush(null, { status: 500, statusText: 'x' });
    expect(failed.count).toBe(0);
    const retry = read();
    http.expectOne(isRows).flush(row('413505'));
    expect(retry.code).toBe('413505');
  });

  it('cambiar de entorno y vencer el tiempo vuelven a pedir; sin tienda no se cachea', () => {
    read();
    http.expectOne(isRows).flush(row('1'));
    resetStoreScopedCaches();
    read();
    http.expectOne(isRows).flush(row('2'));

    const now = Date.now();
    spyOn(Date, 'now').and.returnValue(now + 6 * 60 * 1000);
    read();
    http.expectOne(isRows).flush(row('3'));

    store = null;
    read();
    read();
    expect(http.match(isRows).length).toBe(2);
  });

  it('el nombre de cada cuenta se resuelve una vez por tienda', () => {
    const chart = { data: [{ id: 9, code: '413505', name: 'Bebidas' }] };
    const names: Array<Record<string, string>> = [];
    service.namesByCode(['413505', ' 413505 ', null]).subscribe((n) => names.push(n));
    http.expectOne(isChart).flush(chart);
    service.namesByCode(['413505']).subscribe((n) => names.push(n));
    http.expectNone(isChart);
    expect(names).toEqual([{ '413505': 'Bebidas' }, { '413505': 'Bebidas' }]);
  });
});
