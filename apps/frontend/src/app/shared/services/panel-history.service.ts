import { DOCUMENT, Location } from '@angular/common';
import { DestroyRef, Injectable, Injector, inject } from '@angular/core';
import {
  Event as RouterEvent,
  NavigationCancel,
  NavigationCancellationCode,
  NavigationEnd,
  NavigationError,
  NavigationSkipped,
  NavigationStart,
  Params,
  Router,
} from '@angular/router';

import { UnsavedWorkService } from '../../core/app-update/unsaved-work.service';
import { AuthFacade } from '../../core/store/auth/auth.facade';

export interface PanelBackOptions {
  queryParams?: Params;
  /** El destino lo pidió quien abrió la pantalla (`return_to`…): manda sobre el camino. */
  explicit?: boolean;
}

interface Entry {
  /** Marca que también viaja en `history.state`: une cada entrada con la del navegador. */
  id: string;
  url: string;
  /** Entradas con la misma pantalla (pestañas, filtros) cuentan como una sola. */
  screen: string;
  /** Posición en el historial del navegador, relativa a la primera entrada. */
  pos: number;
  /** Cuándo se llegó. */
  at: number;
  scroll: number;
  /** «Atrás» no vuelve aquí: formulario terminado, paso automático o pantalla ya devuelta. */
  skip: boolean;
  /** Su proceso terminó (`finish`): no se reabre aunque se vuelva a pasar por aquí. */
  finished?: boolean;
}

interface PendingNavigation {
  at: number;
  popstate: boolean;
  /** Dirección y estado que mostraba el navegador al empezar. */
  path: string;
  state: Record<string, unknown> | null;
}

const STORAGE_KEY = 'vendix_panel_history';
const STATE_KEY = 'vxPanel';
const MAX_ENTRIES = 50;
/** Un cambio de pestaña navega enseguida del toque. */
const TAB_WINDOW_MS = 500;
/** Una pantalla que se va sola antes de esto, sin que nadie la toque, solo era de paso. */
const AUTO_REDIRECT_MS = 2000;
const GO_TIMEOUT_MS = 1000;
const SCROLL_RESTORE_MAX_MS = 4000;
const RELEASE_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
const TAB_SELECTOR = '[role="tab"], [data-tab-id]';
const FORM_PATH = /\/(new|create|edit|editor|nuev[oa]|crear|editar|pop|checkout)(\/|$)/;

const pathOf = (url: string): string => url.split(/[?#]/)[0];
/** Las conversaciones de Vex son una sola pantalla. */
const screenOf = (path: string): string => path.replace(/^(\/admin\/vex)\/.*/, '$1');

/**
 * QUI-1374 — el camino recorrido dentro del panel, para que todo botón «Atrás»
 * vuelva a la pantalla anterior real y no al módulo padre.
 *
 * El camino es un espejo del historial del navegador: cada entrada lleva una
 * marca en `history.state`, así el «atrás» del navegador o del celular y el del
 * panel se mueven por el mismo sitio. Volver es un salto exacto (`historyGo`)
 * a una entrada conocida: nunca saca a la persona del panel, y las guardas de
 * permisos y de cambios sin guardar corren como en cualquier navegación.
 *
 * Solo registra mientras hay un layout del panel montado (`attach`); sin él,
 * `back()` va al destino de respaldo.
 */
@Injectable({ providedIn: 'root' })
export class PanelHistoryService {
  private readonly router = inject(Router);
  private readonly location = inject(Location);
  private readonly document = inject(DOCUMENT);
  private readonly work = inject(UnsavedWorkService);
  private readonly injector = inject(Injector);

  private entries: Entry[] = [];
  private index = -1;
  private scope = '';
  private environment = '';
  private panels = 0;
  private started = false;
  /** Recién abierta la página: el camino guardado solo vale si esta entrada es suya. */
  private restored = false;

  private pending: PendingNavigation | null = null;
  /** Salida hacia el respaldo o el destino explícito: la pantalla que se deja no se repite. */
  private returning = false;
  private goingTo: Entry | null = null;
  private goTimer: ReturnType<typeof setTimeout> | undefined;
  private gestureAt = 0;
  private tabAt = 0;
  private stopScroll: (() => void) | null = null;

  /** Lo llama cada pantalla raíz del panel (layouts y Vex) mientras vive. */
  attach(environment: string, destroyRef: DestroyRef): void {
    this.environment = environment;
    this.panels++;
    destroyRef.onDestroy(() => this.panels--);
    if (!this.started) this.start();
    // Layout montado con la navegación ya terminada (cambio de entorno).
    if (!this.router.getCurrentNavigation()) this.commit(this.router.url);
  }

  /** «Atrás»: la pantalla anterior real o, si no hay, `fallback`. */
  back(fallback: string | readonly unknown[], options: PanelBackOptions = {}): void {
    // Un segundo toque mientras se está volviendo saltaría una pantalla de más.
    if (this.goingTo || this.pending?.popstate) return;

    const tree =
      typeof fallback === 'string' && /[?#]/.test(fallback)
        ? this.router.parseUrl(fallback)
        : this.router.createUrlTree(typeof fallback === 'string' ? [fallback] : [...fallback], {
            queryParams: options.queryParams,
          });
    const previous = this.previous();
    if (previous && (!options.explicit || this.covers(previous.url, this.router.serializeUrl(tree)))) {
      this.goTo(previous);
      return;
    }
    this.returning = true;
    void this.router.navigateByUrl(tree).finally(() => (this.returning = false));
  }

  /**
   * La pantalla actual terminó su proceso (mesa cerrada, asistente completado): «Atrás» no la
   * reabre. Se llama antes de salir. Las rutas de crear y editar no lo necesitan: ver `isFinished`.
   */
  finish(): void {
    const current = this.entries[this.index];
    if (!current || !this.isOnScreen(current)) return;
    const path = pathOf(current.url);
    for (const entry of this.entries) if (pathOf(entry.url) === path) entry.finished = true;
    this.save();
  }

  private isOnScreen(entry: Entry): boolean {
    return this.panels > 0 && !this.restored && pathOf(entry.url) === pathOf(this.router.url);
  }

  /** Entorno, usuario, organización y tienda: si algo cambia, el camino anterior se borra. */
  private readScope(): string {
    // Diferido: el encabezado compartido usa este servicio sin necesitar la sesión.
    const auth = this.injector.get(AuthFacade, null);
    return [
      this.environment,
      auth?.userId(),
      auth?.userOrganization()?.id,
      auth?.userStore()?.id,
    ].join('|');
  }

  private previous(): Entry | null {
    if (!this.panels || this.readScope() !== this.scope) return null;
    const current = this.entries[this.index];
    if (!current || pathOf(current.url) !== pathOf(this.router.url)) return null;
    return this.previousOf(this.index);
  }

  private previousOf(index: number): Entry | null {
    const { screen } = this.entries[index];
    for (let i = index - 1; i >= 0; i--) {
      const entry = this.entries[i];
      if (!entry.skip && !entry.finished && entry.screen !== screen) return entry;
    }
    return null;
  }

  private goTo(target: Entry): void {
    this.goingTo = target;
    this.goTimer = setTimeout(() => this.openInPlace(target), GO_TIMEOUT_MS);
    this.location.historyGo(target.pos - this.entries[this.index].pos);
  }

  /** El navegador ya no tiene esa entrada: se abre la pantalla en el lugar de esta. */
  private openInPlace(target: Entry): void {
    this.goingTo = null;
    void this.router.navigateByUrl(target.url, { replaceUrl: true });
  }

  private start(): void {
    this.started = true;
    this.load();
    this.router.events.subscribe((event) => this.onRouterEvent(event));
    const listen = { capture: true, passive: true };
    for (const type of ['pointerdown', 'click', 'keydown']) {
      this.document.addEventListener(type, (event) => this.onGesture(event), listen);
    }
  }

  private onGesture(event: Event): void {
    this.gestureAt = Date.now();
    if (event.type === 'pointerdown' || !(event.target instanceof Element)) return;
    if (event.target.closest(TAB_SELECTOR)) this.tabAt = this.gestureAt;
  }

  private onRouterEvent(event: RouterEvent): void {
    if (event instanceof NavigationStart) this.onStart(event);
    else if (event instanceof NavigationEnd) this.commit(event.urlAfterRedirects);
    else if (event instanceof NavigationCancel) this.onCancel(event.code);
    else if (event instanceof NavigationError) this.onCancel(undefined);
    else if (event instanceof NavigationSkipped) this.onSkipped();
  }

  private onStart(event: NavigationStart): void {
    this.stopScroll?.();
    const current = this.entries[this.index];
    if (current) current.scroll = this.scroller()?.scrollTop ?? 0;
    this.pending = {
      at: Date.now(),
      popstate: event.navigationTrigger === 'popstate',
      path: this.location.path(true),
      state: this.browserState(),
    };
    clearTimeout(this.goTimer);
  }

  /** La navegación no ocurrió. En un «atrás», el navegador ya se había movido. */
  private onCancel(code: NavigationCancellationCode | undefined): void {
    const pending = this.pending;
    this.pending = null;
    this.goingTo = null;
    const current = this.entries[this.index];
    if (!pending || !current) return;
    if (!pending.popstate) {
      // La persona se queda tras tocar un enlace: Angular reescribió esta entrada sin la marca.
      if (this.isOnScreen(current)) this.save();
      return;
    }

    const landed = this.indexOf(pending.state);
    if (
      code === NavigationCancellationCode.Redirect ||
      code === NavigationCancellationCode.SupersededByNewNavigation
    ) {
      // Sigue otra navegación, que parte de donde quedó el navegador.
      if (landed >= 0) this.index = landed;
      else this.clear();
      return;
    }
    if (landed >= 0 && this.entries[landed].pos !== current.pos) {
      // La persona se queda (cambios sin guardar). Angular escribió esta pantalla
      // encima de la anterior: se repone y se regresa a la entrada de esta.
      this.location.replaceState(pending.path, '', pending.state);
      this.location.historyGo(current.pos - this.entries[landed].pos);
    } else if (landed < 0) {
      this.entries = [{ ...current, pos: 0 }];
      this.index = 0;
      this.save();
    }
  }

  /** Misma dirección: no hay pantalla nueva, pero el navegador pudo cambiar de entrada. */
  private onSkipped(): void {
    const target = this.goingTo;
    clearTimeout(this.goTimer);
    this.pending = null;
    this.goingTo = null;
    const landed = this.indexOf(this.browserState());
    if (landed >= 0) this.index = landed;
    if (target && this.entries[this.index]?.id !== target.id) this.openInPlace(target);
  }

  private commit(url: string): void {
    const pending = this.pending;
    const goingTo = this.goingTo;
    this.pending = null;
    this.goingTo = null;
    const navigation = this.router.getCurrentNavigation();
    if (navigation?.extras.skipLocationChange) return;
    if (!this.panels) {
      this.clear();
      return;
    }
    const scope = this.readScope();
    if (scope !== this.scope) {
      this.clear();
      this.scope = scope;
    }

    const known = this.indexOf(this.browserState());
    if (known >= 0) {
      this.index = known;
      Object.assign(this.entries[known], { url, at: Date.now(), skip: false });
    } else {
      if (this.restored || navigation?.trigger === 'popstate') this.clear();
      this.record(url, pending, navigation?.extras.replaceUrl === true);
    }
    this.restored = false;
    this.tabAt = 0;
    this.save();
    const current = this.entries[this.index];
    if (goingTo?.id === current.id) this.restoreScroll(current.scroll);
  }

  private record(url: string, pending: PendingNavigation | null, replaceUrl: boolean): void {
    const current = this.entries[this.index];
    const path = pathOf(url);
    // Igual que el router: la misma dirección reemplaza la entrada, no agrega otra.
    const replaced = replaceUrl || pending?.path === this.location.path(true);
    if (current && replaced && pathOf(current.url) === path) {
      current.url = url;
      return;
    }

    const now = Date.now();
    const is_tab = !!pending && Math.abs(this.tabAt - pending.at) < TAB_WINDOW_MS;
    // Una dirección ya vista sigue siendo la misma pantalla: al guardar se vuelve a la pestaña
    // sin tocarla, y sin esto «Atrás» se quedaría en ella.
    const seen = this.entries
      .slice(0, this.index + 1)
      .reverse()
      .find(({ url: seen_url }) => pathOf(seen_url) === path);
    const entry: Entry = {
      id: `${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      url,
      screen: (is_tab ? current : seen)?.screen ?? screenOf(path),
      pos: !current ? 0 : replaced ? current.pos : current.pos + 1,
      at: now,
      scroll: 0,
      skip: false,
    };
    if (current && replaced) {
      this.entries[this.index] = entry;
      return;
    }
    if (current) current.skip = this.isFinished(current, path, pending?.at ?? now);
    this.entries = [...this.entries.slice(0, this.index + 1), entry].slice(-MAX_ENTRIES);
    this.index = this.entries.length - 1;
  }

  /** `true` si no tiene sentido volver a la pantalla que se deja. */
  private isFinished(entry: Entry, nextPath: string, leftAt: number): boolean {
    if (this.returning) return true;
    if (this.gestureAt <= entry.at && leftAt - entry.at < AUTO_REDIRECT_MS) return true;
    if (!FORM_PATH.test(pathOf(entry.url))) return false;
    // Guardado (o guardándose), o cancelado: volvió a la pantalla que lo abrió.
    const opener = this.previousOf(this.index);
    return (
      this.work.savedAt >= entry.at ||
      this.work.hasSaveInFlight() ||
      (!!opener && pathOf(opener.url) === nextPath)
    );
  }

  private covers(url: string, target: string): boolean {
    if (pathOf(url) !== pathOf(target)) return false;
    const have = this.router.parseUrl(url).queryParams;
    return Object.entries(this.router.parseUrl(target).queryParams).every(
      ([key, value]) => String(have[key]) === String(value),
    );
  }

  private browserState(): Record<string, unknown> | null {
    return (this.location.getState() as Record<string, unknown> | null) ?? null;
  }

  private indexOf(state: Record<string, unknown> | null): number {
    const id = state?.[STATE_KEY];
    return id ? this.entries.findIndex((entry) => entry.id === id) : -1;
  }

  private clear(): void {
    this.entries = [];
    this.index = -1;
    this.storage()?.removeItem(STORAGE_KEY);
  }

  private load(): void {
    try {
      const saved = JSON.parse(this.storage()?.getItem(STORAGE_KEY) ?? 'null');
      if (!Array.isArray(saved?.entries) || !saved.entries[saved.index]) return;
      this.entries = saved.entries;
      this.index = saved.index;
      this.scope = saved.scope;
      this.restored = true;
    } catch {
      /* Copia ilegible: se empieza de cero. */
    }
  }

  /** Marca la entrada del navegador y guarda el camino para que una recarga lo conserve. */
  private save(): void {
    const { id } = this.entries[this.index];
    const state = this.browserState();
    if (state?.[STATE_KEY] !== id) {
      this.location.replaceState(this.location.path(true), '', { ...state, [STATE_KEY]: id });
    }
    try {
      this.storage()?.setItem(
        STORAGE_KEY,
        JSON.stringify({ scope: this.scope, index: this.index, entries: this.entries }),
      );
    } catch {
      /* Sin espacio: el camino sigue en memoria. */
    }
  }

  private storage(): Storage | null {
    try {
      return this.document.defaultView?.sessionStorage ?? null;
    } catch {
      return null;
    }
  }

  /** El panel no desplaza la ventana sino el `<main>` del layout. */
  private scroller(): HTMLElement | null {
    return this.document.querySelector('main');
  }

  /** El contenido llega por partes: se reaplica al crecer, hasta llegar o hasta que la persona toque. */
  private restoreScroll(top: number): void {
    const element = this.scroller();
    const win = this.document.defaultView;
    if (!element || !win) return;
    let observer: ResizeObserver | null = null;
    const stop = (): void => {
      observer?.disconnect();
      clearTimeout(timer);
      for (const type of RELEASE_SCROLL_EVENTS) win.removeEventListener(type, stop, true);
      this.stopScroll = null;
    };
    const apply = (): void => {
      element.scrollTop = top;
    };
    const timer = setTimeout(stop, SCROLL_RESTORE_MAX_MS);
    for (const type of RELEASE_SCROLL_EVENTS) win.addEventListener(type, stop, true);
    this.stopScroll = stop;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(apply);
      for (const child of Array.from(element.children)) observer.observe(child);
    }
    apply();
  }
}
