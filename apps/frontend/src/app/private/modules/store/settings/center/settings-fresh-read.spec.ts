import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';

import { CurrencyFormatService } from '../../../../../shared/pipes';
import { StoreSettingsService } from '../general/services/store-settings.service';

/** QUI-1228 · What is saved back is never the cached copy. */
describe('StoreSettingsService · lectura para guardar', () => {
  let service: StoreSettingsService;
  let http: HttpTestingController;
  const fail = () => http.expectOne((req) => req.url.endsWith('/store/settings')).flush(null, { status: 503, statusText: 'Caído' });

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: Store, useValue: { dispatch: () => undefined } },
        { provide: CurrencyFormatService, useValue: { loadCurrencyForCode: () => Promise.resolve() } },
      ],
    });
    service = TestBed.inject(StoreSettingsService);
    http = TestBed.inject(HttpTestingController);
    service.getSettings().subscribe();
    http.expectOne((req) => req.url.endsWith('/store/settings')).flush({ success: true, data: { pos: {} } });
  });

  afterEach(() => http.verify());

  it('si falla, da el error aunque haya copia en caché', () => {
    const next = jasmine.createSpy('next');
    const error = jasmine.createSpy('error');
    service.getSettings({ forceRefresh: true, allowStale: false }).subscribe({ next, error });
    fail();
    expect(next).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('las demás lecturas siguen usando la copia en caché', () => {
    const next = jasmine.createSpy('next');
    service.getSettings({ forceRefresh: true }).subscribe({ next });
    fail();
    expect(next).toHaveBeenCalledOnceWith({ success: true, data: { pos: {} } });
  });
});
