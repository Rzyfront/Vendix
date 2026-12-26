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
/** La pantalla de siempre del panel de tienda, sin elegir otra. */
const DEFAULT_HOME = '/admin/dashboard';
/** Pasado este tiempo la persona ya está leyendo: no se le cambia la pantalla. */
const OPENING_MS = 10_000;

const same = (a: StartMenuPreference, b: StartMenuPreference): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** QUI-1395 · Pantalla de inicio y favoritos de la persona en el panel de tienda. */
@Injectable({ providedIn: 'root' })
export class StartMenuService {
  private readonly http = inject(HttpClient);
  private readonly authFacade = inject(AuthFacade);
  private readonly menuFilter = inject(MenuFilterService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);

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
    this.router.events
      .pipe(filter((event) => event instanceof NavigationEnd))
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

  /**
   * Llegó lo guardado en la cuenta. Vendix abre con lo que recuerda este equipo;
   * si en otro se eligió otra pantalla de inicio, se pasa a ella, solo mientras
   * la persona no haya tocado nada y no haya entrado por un enlace.
   */
  async accountLoaded(preference: StartMenuPreference): Promise<void> {
    const before = this.preference().home;
    const landing = this.path();
    this.authFacade.startMenuSynced(preference);
    if (preference.home === before || this.authFacade.selectedAppType() !== 'STORE_ADMIN') return;
    const landings = [before, DEFAULT_HOME, this.menuFilter.firstActiveModuleRoute(this.menuFilter.currentMenuTree())];
    if (!landings.includes(landing) || !this.justOpened()) return;

    const home = (await this.homeRoute()) ?? (before ? DEFAULT_HOME : null);
    if (!home || home === landing || this.path() !== landing || !this.justOpened()) return;
    await this.router.navigateByUrl(home, { replaceUrl: true });
  }

  /** Esta página se abrió por la entrada (no por un enlace ni al recargar) y nadie la ha tocado. */
  justOpened(): boolean {
    const [page] = performance.getEntriesByType('navigation');
    if (!page || performance.now() > OPENING_MS) return false;
    const entry = new URL(page.name).pathname.replace(/\/+$/, '');
    // Sin esta API no se puede saber si ya la tocó: se queda donde está.
    return (entry === '' || entry === '/admin') && navigator.userActivation?.hasBeenActive === false;
  }

  private path(): string {
    return this.router.url.split(/[?#]/)[0];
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
