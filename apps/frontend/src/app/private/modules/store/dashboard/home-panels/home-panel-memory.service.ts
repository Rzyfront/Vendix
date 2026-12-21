import {
  Injectable,
  InjectionToken,
  WritableSignal,
  computed,
  effect,
  inject,
  linkedSignal,
  untracked,
} from '@angular/core';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { HomePanelId } from '../../../../../shared/constants/home-panels';

/**
 * Panel del Panel principal en el que está montada una vista. Solo lo provee
 * `HomePanelHostComponent`: la misma pantalla en su ruta propia no lo recibe.
 */
export const HOME_PANEL_ID = new InjectionToken<HomePanelId>('HOME_PANEL_ID');

/**
 * Filtros del Panel principal en memoria: al cambiar de módulo y volver, cada
 * panel queda como se dejó. Viven mientras la app esté abierta (nada va al
 * navegador ni al servidor).
 *
 * Son de una tienda y un usuario: al cambiar de tienda o cerrar sesión se
 * vacían (mismo criterio que `CrmInboxFiltersState`).
 */
@Injectable({ providedIn: 'root' })
export class HomePanelMemoryService {
  private readonly auth = inject(AuthFacade);

  /** `<tienda>:<usuario>`; cualquier cambio vacía lo guardado. */
  private readonly scope = computed(
    () => `${this.auth.userStore()?.id ?? ''}:${this.auth.userId() ?? ''}`,
  );
  private readonly saved = linkedSignal<string, Readonly<Record<string, object>>>({
    source: this.scope,
    computation: () => ({}),
  });

  constructor() {
    // `linkedSignal` es perezoso: sin un lector, cerrar sesión y volver a entrar
    // con el mismo usuario pasaría inadvertido y no vaciaría nada.
    effect(() => void this.saved());
  }

  /**
   * Restaura en `state` lo guardado bajo `key` y guarda cada cambio posterior.
   * Se llama en un contexto de inyección, antes de la primera carga de datos.
   */
  remember<T extends object>(
    key: string,
    state: { readonly [K in keyof T]: WritableSignal<T[K]> },
  ): void {
    const names = Object.keys(state) as (keyof T)[];
    const scope = untracked(this.scope);
    const previous = untracked(this.saved)[key] as T | undefined;
    if (previous) for (const name of names) state[name].set(previous[name]);

    effect(() => {
      const next = {} as T;
      for (const name of names) next[name] = state[name]();
      untracked(() => {
        // Una vista abierta antes de cambiar de tienda no escribe en la nueva.
        if (this.scope() !== scope) return;
        this.saved.update((all) => ({ ...all, [key]: next }));
      });
    });
  }
}

/**
 * Recuerda los filtros de una vista si está dentro del Panel principal; en su
 * ruta propia no hace nada. `part` distingue las partes de un mismo panel.
 */
export function rememberInHomePanel<T extends object>(
  part: string,
  state: { readonly [K in keyof T]: WritableSignal<T[K]> },
): void {
  const panel = inject(HOME_PANEL_ID, { optional: true });
  if (panel) inject(HomePanelMemoryService).remember(`${panel}/${part}`, state);
}
