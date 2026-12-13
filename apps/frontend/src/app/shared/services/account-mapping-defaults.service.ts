import { Injectable, inject } from '@angular/core';
import { Observable, catchError, forkJoin, map, of, shareReplay } from 'rxjs';

import { AccountingService } from '../../private/modules/store/accounting/services/accounting.service';
import { ChartAccountLookupService } from './chart-account-lookup.service';
import type { MappingRowLike } from '../utils/account-mapping-defaults.util';

/**
 * Lecturas de solo presentación para los formularios de cuentas de tienda:
 * las filas de Mapeos (la cuenta que aplica el motor cuando el formulario
 * queda vacío) y los nombres de las cuentas elegidas.
 *
 * Falla blando: quien edita puede no tener el permiso de Mapeos; sin filas el
 * formulario sigue diciendo «Por defecto» sin romperse.
 */
@Injectable({ providedIn: 'root' })
export class AccountMappingDefaultsService {
  private readonly accounting = inject(AccountingService);
  private readonly chart = inject(ChartAccountLookupService);
  private readonly names = new Map<string, Observable<string>>();

  /** Filas de Mapeos de la tienda (`GET /store/accounting/account-mappings`). */
  storeRows(): Observable<MappingRowLike[]> {
    return this.accounting.getAccountMappings().pipe(
      map((res) => {
        const data = (res as { data?: unknown })?.data;
        return Array.isArray(data) ? (data as MappingRowLike[]) : [];
      }),
      catchError(() => of([] as MappingRowLike[])),
    );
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
    let cached = this.names.get(code);
    if (!cached) {
      cached = this.chart.resolveByCode(code).pipe(
        map((account) => account?.name ?? ''),
        catchError(() => of('')),
        shareReplay({ bufferSize: 1, refCount: false }),
      );
      this.names.set(code, cached);
    }
    return cached;
  }
}
