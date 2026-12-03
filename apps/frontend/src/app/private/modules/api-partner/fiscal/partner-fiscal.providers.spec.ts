import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { EnvironmentInjector, createEnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { firstValueFrom } from 'rxjs';

import { environment } from '../../../../../environments/environment';
import { DianConfigApiService } from '../../../../shared/services/dian';
import { TENANT_CAPABILITY } from '../../super-admin/tenants/services/superadmin-dian-context.factory';
import { TenantContextStore } from '../../super-admin/tenants/state/tenant-context.store';

import { providePartnerMerchantFiscal } from './partner-fiscal.providers';

describe('Partner «Configurar DIAN» providers (C2b)', () => {
  let http: HttpTestingController;
  let branch: EnvironmentInjector;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
    // Same shape as the `:merchantId` route: its own environment injector.
    branch = createEnvironmentInjector(
      providePartnerMerchantFiscal(),
      TestBed.inject(EnvironmentInjector),
    );
  });

  afterEach(() => {
    http.verify();
    branch.destroy();
  });

  const seed = (merchantId: number, capabilities: Record<string, boolean>) => {
    const store = branch.get(TenantContextStore);
    store.seed(merchantId);
    http
      .expectOne(
        `${environment.apiUrl}/organization/api-partner/merchants/${merchantId}/fiscal-profile`,
      )
      .flush({
        success: true,
        data: {
          header: { store_name: 'Comercio Propio', organization_name: 'Aliado' },
          scope: { fiscal_scope: 'STORE', owns_fiscal_identity: true },
          fiscal_identity: { nit: '900123456' },
          dian_configs: [],
          resolutions: [],
          subscription: null,
          capabilities,
        },
      });
    return store;
  };

  it('loads the merchant profile from the partner rail, never from superadmin/tenants', () => {
    const store = seed(101, {});
    expect(store.tenantName()).toBe('Comercio Propio');
    http.expectNone((req) => req.url.includes('superadmin/tenants'));
  });

  it('points the shared DIAN API at organization/api-partner/merchants/:id/invoicing', () => {
    seed(101, {});
    const api = branch.get(DianConfigApiService);

    void firstValueFrom(api.getFiscalReadiness());
    const readiness = http.expectOne(
      `${environment.apiUrl}/organization/api-partner/merchants/101/invoicing/dian-config/fiscal-readiness`,
    );
    expect(readiness.request.method).toBe('GET');
    readiness.flush({ success: true, data: { fiscal_scope: 'STORE', axes: [] } });

    void firstValueFrom(api.getResolutionsInUse());
    const inUse = http.expectOne(
      `${environment.apiUrl}/organization/api-partner/merchants/101/invoicing/resolutions/in-use`,
    );
    expect(inUse.request.method).toBe('GET');
    inUse.flush({ success: true, data: {} });
  });

  it('gates the console buttons with the capabilities of the profile', () => {
    seed(101, {
      [TENANT_CAPABILITY.dianWrite]: true,
      [TENANT_CAPABILITY.dianCertificateWrite]: true,
      [TENANT_CAPABILITY.dianPromote]: false,
    });
    const api = branch.get(DianConfigApiService);

    expect(api.capabilities()).toEqual({
      writeConfig: true,
      uploadCertificate: true,
      runTestSet: true,
      promoteToProduction: false,
    });
  });

  it('refuses to build a URL before the merchant is seeded', () => {
    const api = branch.get(DianConfigApiService);
    expect(() => api.getFiscalReadiness()).toThrowError(/not seeded/);
  });
});
