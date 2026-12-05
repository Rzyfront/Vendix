import { Injectable, inject, type Provider } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import type { Observable } from 'rxjs';

import { environment } from '../../../../../environments/environment';
import {
  DIAN_API_CONTEXT,
  DianConfigApiService,
  type DianApiCapabilities,
  type DianApiContext,
} from '../../../../shared/services/dian';
import type {
  TenantApiResponse,
  TenantProfile,
  TenantScopeSegment,
} from '../../super-admin/tenants/interfaces/tenant-profile.interface';
import { TENANT_CAPABILITY } from '../../super-admin/tenants/services/superadmin-dian-context.factory';
import { SuperadminTenantApiService } from '../../super-admin/tenants/services/superadmin-tenant-api.service';
import {
  TENANT_PROFILE_SCOPE,
  TenantContextStore,
  type TenantProfileScopeConfig,
} from '../../super-admin/tenants/state/tenant-context.store';

/** Route of the merchant list of «Configurar DIAN» in the partner app. */
export const PARTNER_FISCAL_ROUTE = '/admin/fiscal';

/** Route param that carries the merchant (store) id. */
export const PARTNER_FISCAL_ID_PARAM = 'merchantId';

/** Relative API base of one merchant in the partner rail, without trailing slash. */
export function partnerMerchantApiBase(store: TenantContextStore): string {
  const merchantId = store.tenantId();
  if (merchantId === null) {
    // Same fail-loud rule as the super admin console: never fall back to the
    // default `store/invoicing` base, which would hit another store.
    throw new Error(
      'Partner fiscal context is not seeded: the merchant id is unknown.',
    );
  }
  return `organization/api-partner/merchants/${merchantId}`;
}

/**
 * Profile source of the shared `TenantContextStore` for the partner app.
 *
 * Replaces `SuperadminTenantApiService` only under the partner route: the
 * store calls `getProfile(scope, id)` and gets the merchant's profile from the
 * partner rail, which is scoped to the partner's own organization.
 */
@Injectable()
export class PartnerFiscalProfileApiService {
  private readonly http = inject(HttpClient);

  getProfile(
    _scope: TenantScopeSegment,
    merchantId: number,
  ): Observable<TenantApiResponse<TenantProfile>> {
    return this.http.get<TenantApiResponse<TenantProfile>>(
      `${environment.apiUrl}/organization/api-partner/merchants/${merchantId}/fiscal-profile`,
    );
  }
}

/** DIAN context of the shared console, pointed at the partner rail. */
export function createPartnerDianContext(
  store: TenantContextStore,
): DianApiContext {
  return {
    basePath: () => `${partnerMerchantApiBase(store)}/invoicing`,
    capabilities: (): DianApiCapabilities => ({
      writeConfig: store.can(TENANT_CAPABILITY.dianWrite),
      uploadCertificate: store.can(TENANT_CAPABILITY.dianCertificateWrite),
      runTestSet: store.can(TENANT_CAPABILITY.dianWrite),
      promoteToProduction: store.can(TENANT_CAPABILITY.dianPromote),
    }),
  };
}

const PARTNER_PROFILE_SCOPE: TenantProfileScopeConfig = {
  scope: 'stores',
  idParam: PARTNER_FISCAL_ID_PARAM,
  exitRoute: PARTNER_FISCAL_ROUTE,
};

/**
 * Providers of one merchant's console: the super admin context store and
 * seed guard reused as-is, with the profile and the API base re-pointed to
 * `organization/api-partner/merchants/:merchantId`.
 *
 * `DianConfigApiService` is re-provided on purpose (it is `providedIn: 'root'`
 * and would otherwise resolve the root `DIAN_API_CONTEXT`, i.e. the user's own
 * `store/invoicing`). Same reasoning as `provideSuperadminDianApi()`.
 */
export function providePartnerMerchantFiscal(): Provider[] {
  return [
    { provide: TENANT_PROFILE_SCOPE, useValue: PARTNER_PROFILE_SCOPE },
    { provide: SuperadminTenantApiService, useClass: PartnerFiscalProfileApiService },
    TenantContextStore,
    {
      provide: DIAN_API_CONTEXT,
      useFactory: () => createPartnerDianContext(inject(TenantContextStore)),
    },
    DianConfigApiService,
  ];
}
