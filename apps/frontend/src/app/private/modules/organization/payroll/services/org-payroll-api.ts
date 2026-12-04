import { InjectionToken, type Provider } from '@angular/core';

/**
 * F7b · F7-R17: where the operational payroll API of the organization lives.
 * Mirrors `DIAN_API_CONTEXT` / `provideOrgDianApi`: the default is the
 * organization rail, so any consumer that wants another rail overrides the
 * token with `provideOrgPayrollApi()` or its own context.
 */
export interface OrgPayrollApiContext {
  basePath: () => string;
}

export function createOrgPayrollContext(): OrgPayrollApiContext {
  return { basePath: () => 'organization/payroll' };
}

export const ORG_PAYROLL_API = new InjectionToken<OrgPayrollApiContext>(
  'ORG_PAYROLL_API',
  { providedIn: 'root', factory: createOrgPayrollContext },
);

export function provideOrgPayrollApi(): Provider[] {
  return [{ provide: ORG_PAYROLL_API, useFactory: createOrgPayrollContext }];
}
