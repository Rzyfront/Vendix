import { Injectable, inject } from '@angular/core';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';

/** Vista de Agenda que recuerda su propia preferencia. */
export type AgendaCancelledView = 'calendario' | 'programacion';

type CancelledPreference = Partial<Record<AgendaCancelledView, boolean>>;

const PREFERENCE_KEY = 'agenda_show_cancelled';
const CACHE_KEY = 'vendix_agenda_show_cancelled';

/**
 * «Mostrar canceladas» recordado por usuario y por vista de Agenda. Mismo
 * patrón que `AgendaPreferencesService` de pedidos programados: la fuente de
 * verdad es `user_settings.config.preferences.agenda_show_cancelled`
 * (`PUT /auth/settings`, que REEMPLAZA `config`: se guarda mezclando sobre el
 * vigente) y `localStorage` solo acelera el arranque. Por defecto, ocultas.
 */
@Injectable({ providedIn: 'root' })
export class AgendaCancelledPreferenceService {
  private readonly authFacade = inject(AuthFacade);

  showCancelled(view: AgendaCancelledView): boolean {
    const server = this.sanitize(
      this.settings()?.config?.preferences?.[PREFERENCE_KEY],
    );
    if (server && view in server) return server[view] === true;
    return this.cached()[view] === true;
  }

  save(view: AgendaCancelledView, show: boolean): void {
    if (this.showCancelled(view) === show) return;
    const current = this.settings();
    const config = current?.config ?? {};
    const preferences = config.preferences ?? {};
    const next: CancelledPreference = {
      ...this.cached(),
      ...(this.sanitize(preferences[PREFERENCE_KEY]) ?? {}),
      [view]: show,
    };
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(next));
    } catch {
      // Sin almacenamiento local: la preferencia igual viaja al servidor.
    }
    // Sin la acción disponible (p. ej. sesión aún sin cargar) queda la caché local.
    if (typeof this.authFacade.updateUserSettings !== 'function') return;
    this.authFacade.updateUserSettings(
      { config: { ...config, preferences: { ...preferences, [PREFERENCE_KEY]: next } } },
      { silent: true },
    );
  }

  /** Ajustes del usuario o `null` si aún no están disponibles. */
  private settings(): any {
    const read = this.authFacade.userSettings;
    return typeof read === 'function' ? read() : null;
  }

  private cached(): CancelledPreference {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      return (raw && this.sanitize(JSON.parse(raw))) || {};
    } catch {
      return {};
    }
  }

  private sanitize(raw: unknown): CancelledPreference | null {
    if (!raw || typeof raw !== 'object') return null;
    const record = raw as Record<string, unknown>;
    const out: CancelledPreference = {};
    for (const view of ['calendario', 'programacion'] as const) {
      if (typeof record[view] === 'boolean') out[view] = record[view] as boolean;
    }
    return out;
  }
}
