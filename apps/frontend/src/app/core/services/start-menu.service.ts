import { HttpClient } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { Subject, catchError, concatMap, filter, firstValueFrom, map, of, timeout } from 'rxjs';

import { environment } from '../../../environments/environment';
import { ToastService } from '../../shared/components/toast/toast.service';
import { AuthFacade } from '../store/auth/auth.facade';
import { StartMenuPreference, availableHome, readStartMenu } from '../utils/start-menu.util';
import { MenuFilterService } from './menu-filter.service';

/** El menú filtrado sale enseguida; si no llega, se abre la pantalla de siempre. */
const MENU_TIMEOUT_MS = 1500;
/** El inicio de sesión puede pedir el aterrizaje dos veces seguidas. */
const MAX_HOME_ATTEMPTS = 3;

const same = (a: StartMenuPreference, b: StartMenuPreference): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** QUI-1395 · Pantalla de inicio y favoritos de la persona en el panel de tienda. */
@Injectable({ providedIn: 'root' })
export class StartMenuService {
  private readonly http = inject(HttpClient);
  private readonly authFacade = inject(AuthFacade);
  private readonly menuFilter = inject(MenuFilterService);
  private readonly toast = inject(ToastService);

  readonly preference = computed(() => readStartMenu(this.authFacade.userSettings()?.config), {
    equal: same,
  });

  private readonly pending = signal(0);
  readonly saving = computed(() => this.pending() > 0);

  /** Lo último que confirmó el servidor, para volver si un guardado falla. */
  private confirmed: StartMenuPreference = { home: null, favorites: [] };
  private readonly saves = new Subject<StartMenuPreference>();

  /** Veces que se envió a la pantalla de inicio sin que ninguna abriera. */
  private homeAttempts = 0;

  constructor() {
    inject(Router)
      .events.pipe(filter((event) => event instanceof NavigationEnd))
      .subscribe(() => (this.homeAttempts = 0));

    // Uno tras otro: cada guardado lleva todo, así que manda el último.
    this.saves
      .pipe(concatMap((next) => this.put(next).pipe(map((ok) => ({ next, ok })))))
      .subscribe(({ next, ok }) => {
        this.pending.update((count) => count - 1);
        if (ok) {
          this.confirmed = next;
        } else if (!this.saving()) {
          this.authFacade.startMenuSynced(this.confirmed);
          this.toast.error('No pudimos guardar el cambio. Intenta de nuevo.');
        }
      });
  }

  /** Se ve al instante y se guarda en la cuenta. */
  save(change: Partial<StartMenuPreference>): void {
    const current = this.preference();
    const next = { ...current, ...change };
    if (same(current, next)) return;
    if (!this.saving()) this.confirmed = current;
    this.pending.update((count) => count + 1);
    this.authFacade.startMenuSynced(next);
    this.saves.next(next);
  }

  /**
   * Pantalla de inicio elegida, si el menú de la persona la muestra hoy. `null`
   * = la de siempre. Si su propio control de acceso la devuelve a `/admin`, tras
   * unos intentos también se abre la de siempre: nunca queda en un bucle.
   */
  async homeRoute(): Promise<string | null> {
    const { home } = this.preference();
    if (!home || this.homeAttempts >= MAX_HOME_ATTEMPTS) return null;
    const menu = await firstValueFrom(
      this.menuFilter
        .filteredTree$(this.menuFilter.currentMenuTree())
        .pipe(timeout({ first: MENU_TIMEOUT_MS }), catchError(() => of([]))),
    );
    const route = availableHome(menu, home);
    if (route) this.homeAttempts++;
    return route;
  }

  private put(preference: StartMenuPreference) {
    return this.http
      .put<{ success: boolean }>(`${environment.apiUrl}/auth/settings/start-menu`, preference)
      .pipe(
        // `ResponseService.error` puede responder 200 con `success: false`.
        map((response) => response.success),
        catchError(() => of(false)),
      );
  }
}
