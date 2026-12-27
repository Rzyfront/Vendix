import { Injectable, inject } from '@angular/core';
import { Params, Router } from '@angular/router';

import type { FilterValues } from '../components/options-dropdown/options-dropdown.interfaces';

/** Qué valor acepta un filtro en la URL; lo demás (editado a mano) se ignora. */
export interface ListUrlRule {
  accepts: (value: string) => boolean;
  /** Filtro de selección múltiple: viaja como `?clave=a&clave=b`. */
  multi?: boolean;
}

export interface ListUrlConfig {
  /** Ruta del listado, la misma a la que vuelve el detalle. */
  path: string;
  rules: Record<string, ListUrlRule>;
}

export interface ListUrlState {
  search: string;
  page: number;
  values: FilterValues;
}

const isPositiveInt = (value: string) => /^[1-9]\d{0,8}$/.test(value);

export const urlId = (multi = false): ListUrlRule => ({ accepts: isPositiveInt, multi });
export const urlOneOf = (values: readonly string[], multi = false): ListUrlRule => ({
  accepts: (value) => values.includes(value),
  multi,
});
export const urlText = (): ListUrlRule => ({ accepts: (value) => value.length <= 120 });
/** `YYYY-MM-DD` o `YYYY-MM-DDTHH:mm`, que existan en el calendario. */
export const urlDate = (): ListUrlRule => ({
  accepts: (value) => {
    if (!/^\d{4}-\d{2}-\d{2}(T([01]\d|2[0-3]):[0-5]\d)?$/.test(value)) return false;
    const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
    return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value.slice(0, 10));
  },
});

/**
 * La página pedida se vació mientras se trabajaba en un registro (se validó, archivó o cambió
 * de estado su única fila): la última página que sí existe, o `null` si no hay que moverse.
 */
export function lastPageIfEmptied(
  rows: number,
  total: number | null | undefined,
  page: number | null | undefined,
  limit: number | null | undefined,
): number | null {
  const current = Number(page);
  const last = Math.ceil(Number(total) / Number(limit));
  return rows === 0 && last >= 1 && last < current && Number.isFinite(last) ? last : null;
}

/**
 * QUI-1331 — búsqueda, filtros y página de un listado en la URL, para que
 * sobrevivan a recargar y a entrar a un detalle y volver.
 *
 * El detalle no necesita saber nada: `app-sticky-header` pregunta aquí con qué
 * filtros se vio por última vez la ruta a la que vuelve. Entrar al listado
 * desde el menú (URL sin filtros) lo deja limpio, como siempre.
 */
@Injectable({ providedIn: 'root' })
export class ListUrlStateService {
  private readonly router = inject(Router);
  private readonly lastSeen = new Map<string, Params>();

  /** Lee la URL al abrir el listado. */
  read(config: ListUrlConfig): ListUrlState {
    const params: Params = this.router.routerState?.snapshot?.root?.queryParams ?? {};
    const values: FilterValues = {};
    for (const [key, rule] of Object.entries(config.rules)) {
      const valid = [params[key]].flat().filter((v): v is string => !!v && rule.accepts(String(v)));
      if (valid.length) values[key] = rule.multi ? valid : valid[0];
    }
    const page = String([params['page']].flat()[0] ?? '');
    const search = [params['search']].flat()[0];
    const state: ListUrlState = {
      search: search ? String(search) : '',
      page: isPositiveInt(page) ? Number(page) : 1,
      values,
    };
    this.lastSeen.set(config.path, this.toParams(config, state));
    return state;
  }

  /** Refleja el estado en la URL sin apilar historial ni tocar otros parámetros. */
  write(config: ListUrlConfig, state: ListUrlState): void {
    const params = this.toParams(config, state);
    this.lastSeen.set(config.path, params);
    const keys = ['search', ...Object.keys(config.rules), 'page'];
    void this.router.navigate([], {
      queryParams: Object.fromEntries(keys.map((key) => [key, params[key] ?? null])),
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  /** Parámetros con los que se vio por última vez el listado de esa ruta. */
  returnParams(path: string): Params | undefined {
    const params = this.lastSeen.get(path);
    return params && Object.keys(params).length ? params : undefined;
  }

  private toParams(config: ListUrlConfig, state: ListUrlState): Params {
    const params: Params = {};
    if (state.search) params['search'] = state.search;
    for (const [key, rule] of Object.entries(config.rules)) {
      const valid = [state.values[key]].flat().filter((v): v is string => !!v && rule.accepts(v));
      if (valid.length) params[key] = rule.multi ? valid : valid[0];
    }
    if (state.page > 1) params['page'] = String(state.page);
    return params;
  }
}
