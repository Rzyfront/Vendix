import { InjectionToken } from '@angular/core';

/** Which tax-categories API the shared Impuestos de venta screen talks to. */
export interface TaxesApiConfig {
  /** Path under `environment.apiUrl`. */
  basePath: string;
  /** Hides create, seed, edit and archive (the screen only reads). */
  readOnly: boolean;
  scope: 'store' | 'organization';
}

/** Default: the store panel, `store/taxes`, read and write (unchanged). */
export const TAXES_API_CONFIG = new InjectionToken<TaxesApiConfig>('TAXES_API_CONFIG', {
  providedIn: 'root',
  factory: () => ({ basePath: '/store/taxes', readOnly: false, scope: 'store' }),
});
