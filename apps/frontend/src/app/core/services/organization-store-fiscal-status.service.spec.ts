import { computed, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { OrganizationStoreFiscalStatusService } from './organization-store-fiscal-status.service';

describe('OrganizationStoreFiscalStatusService (H9: sin escrituras de señal al calcular el menú)', () => {
  let service: OrganizationStoreFiscalStatusService;
  let httpMock: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideHttpClient(), provideHttpClientTesting()],
    });
    service = TestBed.inject(OrganizationStoreFiscalStatusService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  it('tras una carga fallida e invalidate(), ensureLoaded dentro de un computed no lanza y recarga', () => {
    service.ensureLoaded('org-1');
    httpMock.expectOne((req) => req.url.endsWith('/organization/settings/fiscal-status')).error(new ProgressEvent('error'));
    expect(service.isPending('org-1')).toBeFalse();

    service.invalidate();

    const menuPass = computed(() => {
      service.version();
      service.ensureLoaded('org-1');
      return service.isPending('org-1');
    });
    expect(() => menuPass()).not.toThrow();
    expect(menuPass()).toBeTrue();

    httpMock.expectOne((req) => req.url.endsWith('/organization/settings/fiscal-status')).flush({
      data: { store_statuses: [{ fiscal_status: { invoicing: { state: 'ACTIVE' } } }] },
    });
    expect(service.storeStatuses('org-1')?.length).toBe(1);
    httpMock.verify();
  });
});
