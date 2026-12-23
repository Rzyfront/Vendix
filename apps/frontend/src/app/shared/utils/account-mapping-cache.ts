import {
  MonoTypeOperatorFunction,
  Observable,
  catchError,
  shareReplay,
  tap,
  throwError,
} from 'rxjs';

import { registerStoreSwitchReset } from '../../core/utils/store-scoped-cache';

/**
 * QUI-1238 — caché compartida de Mapeos y nombres de cuentas para los
 * formularios que dicen «Por defecto: …». Una entrada por ámbito (tienda u
 * organización), vaciada al guardar Mapeos o el plan de cuentas y al cambiar de
 * entorno. El vencimiento cubre lo que edite otra persona en otra sesión.
 */
const TTL_MS = 5 * 60 * 1000;

interface CacheEntry {
  observable: Observable<unknown>;
  at: number;
}

const entries = new Map<string, CacheEntry>();

registerStoreSwitchReset(invalidateAccountMappingCache);

/** Vacía la caché: la próxima lectura vuelve a pedir al servidor. */
export function invalidateAccountMappingCache(): void {
  entries.clear();
}

/**
 * Lectura cacheada de `key`. `null` (sin tienda u organización conocida) no se
 * cachea: no se sabría de quién es el dato. Un error nunca queda guardado.
 */
export function cachedAccountMappingRead<T>(
  key: string | null,
  fetch: () => Observable<T>,
): Observable<T> {
  if (key === null) return fetch();
  const hit = entries.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.observable as Observable<T>;

  const entry: CacheEntry = {
    at: Date.now(),
    observable: fetch().pipe(
      catchError((error) => {
        if (entries.get(key) === entry) entries.delete(key);
        return throwError(() => error);
      }),
      shareReplay({ bufferSize: 1, refCount: false }),
    ),
  };
  entries.set(key, entry);
  return entry.observable as Observable<T>;
}

/**
 * Para las escrituras de Mapeos o del plan de cuentas. También invalida con
 * error: el servidor pudo guardar aunque la respuesta se perdiera.
 */
export function invalidatesAccountMappings<T>(): MonoTypeOperatorFunction<T> {
  return tap({
    next: () => invalidateAccountMappingCache(),
    error: () => invalidateAccountMappingCache(),
  });
}
