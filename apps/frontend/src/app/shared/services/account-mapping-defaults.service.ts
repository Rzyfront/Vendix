import { Injectable, inject } from '@angular/core';
import { Observable, catchError, defer, forkJoin, map, of } from 'rxjs';

import { AuthFacade } from '../../core/store/auth/auth.facade';
import { activeStoreId } from '../../core/utils/store-scoped-cache';
import { AccountingService } from '../../private/modules/store/accounting/services/accounting.service';
import { ChartAccountLookupService } from './chart-account-lookup.service';
import { cachedAccountMappingRead } from '../utils/account-mapping-cache';
import type { MappingRowLike } from '../utils/account-mapping-defaults.util';

/**
 * Lecturas de solo presentación para los formularios de cuentas de tienda:
 * las filas de Mapeos (la cuenta que aplica el motor cuando el formulario
 * queda vacío) y los nombres de las cuentas elegidas.
 *
 * Falla blando: quien edita puede no tener el permiso de Mapeos; sin filas el
 * formulario sigue diciendo «Por defecto» sin romperse.
 *
 * Todas las pantallas de la misma tienda comparten una sola petición
 * (`account-mapping-cache`), hasta que se guarda en Mapeos.
 */
@Injectable({ providedIn: 'root' })
export class AccountMappingDefaultsService {
  private readonly accounting = inject(AccountingService);
  private readonly chart = inject(ChartAccountLookupService);
  private readonly auth = inject(AuthFacade);

  /** Filas de Mapeos de la tienda (`GET /store/accounting/account-mappings`). */
  storeRows(): Observable<MappingRowLike[]> {
    return defer(() =>
      cachedAccountMappingRead(this.storeKey('rows'), () =>
        this.accounting.getAccountMappings().pipe(
          map((res) => {
            const data = (res as { data?: unknown })?.data;
            return Array.isArray(data) ? (data as MappingRowLike[]) : [];
          }),
        ),
      ),
    ).pipe(catchError(() => of([] as MappingRowLike[])));
  }

  /** Nombre del plan para cada código; los desconocidos quedan fuera del mapa. */
  namesByCode(
    codes: readonly (string | null | undefined)[],
  ): Observable<Record<string, string>> {
    const unique = Array.from(
      new Set(codes.map((c) => c?.trim() ?? '').filter(Boolean)),
    );
    if (!unique.length) return of({});
    return forkJoin(
      unique.map((code) =>
        this.nameOf(code).pipe(map((name) => [code, name] as const)),
      ),
    ).pipe(
      map((pairs) =>
        Object.fromEntries(pairs.filter(([, name]) => !!name)),
      ),
    );
  }

  private nameOf(code: string): Observable<string> {
    return cachedAccountMappingRead(this.storeKey(`name:${code}`), () =>
      this.chart.resolveByCode(code).pipe(map((account) => account?.name ?? '')),
    ).pipe(catchError(() => of('')));
  }

  /** Clave por tienda activa; sin tienda conocida no se cachea. */
  private storeKey(suffix: string): string | null {
    const storeId = activeStoreId(this.auth);
    return storeId === null ? null : `store:${storeId}:${suffix}`;
  }
}
