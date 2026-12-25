import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, NavigationError, Router } from '@angular/router';
import { MesaUrlStrategy } from '../routing/mesa-url.strategy';
import { ToastService } from '../../shared/components/toast/toast.service';
import { AppUpdateProbeService } from './app-update-probe.service';
import {
  PublishedShell,
  ReminderLadder,
  isChunkLoadError,
  isCommercialPage,
  isVersionId,
  readDocumentVersion,
} from './app-update.util';
import { UnsavedWorkService } from './unsaved-work.service';

export type UpdateNotice =
  /** Hay versión nueva. Ignorarlo equivale a «Recordarme más tarde». */
  | { kind: 'available' }
  /** Una pantalla no cargó porque la app abierta es de una versión anterior. */
  | { kind: 'section-updated'; url: string | null }
  /** Una pantalla no cargó por otra causa (casi siempre, la conexión). */
  | { kind: 'section-failed'; url: string | null; retried: boolean }
  /** Hay algo que la recarga borraría: se dice antes. `update` = es para cambiar de versión. */
  | { kind: 'confirm'; lost: string[]; url: string | null; update: boolean }
  | { kind: 'updating' }
  | { kind: 'message'; text: string };

/** Consulta cada 4 a 7 minutos: variación al azar para que no pregunten todos a la vez. */
const POLL_MIN_MS = 4 * 60_000;
const POLL_SPREAD_MS = 3 * 60_000;
/** Al volver a la pestaña no se consulta si ya se consultó hace menos de esto. */
const RETURN_THROTTLE_MS = 30_000;
const CONFIRM_DELAY_MS = 5_000;
const CHUNK_CONFIRM_DELAY_MS = 800;
/** Sin tocarlo, el aviso se retira solo. */
export const NOTICE_VISIBLE_MS = 30_000;
/** Con un diálogo abierto (cobro, formulario) se espera a que lo cierren, hasta este límite. */
const DIALOG_RETRY_MS = 15_000;
const DIALOG_MAX_WAIT_MS = 10 * 60_000;
const SAVING_WAIT_MS = 10_000;
const RELOAD_GIVE_UP_MS = 15_000;
const ATTEMPT_TTL_MS = 10 * 60_000;

const STILL_SAVING = 'Todavía se está guardando algo. Inténtalo de nuevo en un momento.';

const ATTEMPT_KEY = 'vendix:update-attempt';
const AUTO_RELOADED_KEY = 'vendix:update-auto-reloaded';
const EMBEDDED_RELOAD_KEY = 'vendix:chunk-reload-attempted';
const REMINDER_LOCK = 'vendix-update-reminder';

/** QUI-1332 — detecta una versión nueva, avisa sin estorbar y actualiza cuando la persona decide. */
@Injectable({ providedIn: 'root' })
export class AppUpdateService {
  private readonly probe = inject(AppUpdateProbeService);
  private readonly work = inject(UnsavedWorkService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly mesaUrl = inject(MesaUrlStrategy);
  private readonly destroyRef = inject(DestroyRef);

  private readonly current = signal<UpdateNotice | null>(null);
  readonly notice = this.current.asReadonly();
  /** Pantallas que dibujan el aviso dentro de su propio diseño (cocina): el flotante no sale. */
  private readonly inlineHosts = signal(0);
  readonly shownInline = computed(() => this.inlineHosts() > 0);

  private started = false;
  private ownVersion: string | null = null;
  private ladder: ReminderLadder | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | undefined;
  private hideTimer: ReturnType<typeof setTimeout> | undefined;
  private checking = false;
  private lastCheckAt = 0;
  private retriedUrl: string | null = null;
  private dialogWaitSince = 0;
  /** Recarga ya aceptada: el navegador no vuelve a preguntar «¿Salir del sitio?». */
  private reloadAccepted = false;
  private readonly handledErrors = new WeakSet<object>();
  private readonly listeners = new AbortController();

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.listeners.abort();
      clearTimeout(this.pollTimer);
      clearTimeout(this.hideTimer);
    });
  }

  start(): void {
    if (this.started || typeof window === 'undefined') return;
    const { signal } = this.listeners;
    if (this.isEmbedded()) {
      window.addEventListener('unhandledrejection', this.reloadEmbeddedOnce, { signal });
      return;
    }
    this.started = true;
    this.work.startTracking(document);
    window.addEventListener('beforeunload', this.skipAcceptedPrompt, { capture: true, signal });
    window.addEventListener(
      'unhandledrejection',
      (event) => {
        if (isChunkLoadError(event.reason)) this.reportChunkFailure(event.reason);
      },
      { signal },
    );
    this.router.events.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((event) => {
      if (event instanceof NavigationError && isChunkLoadError(event.error)) {
        this.reportChunkFailure(event.error, event.url);
      } else if (event instanceof NavigationEnd) {
        const kind = this.current()?.kind;
        if (kind === 'section-updated' || kind === 'section-failed') this.hide();
      }
    });
    this.storage('session')?.removeItem(EMBEDDED_RELOAD_KEY);

    // Sin versión en el HTML (portada comercial, desarrollo local) no hay con qué comparar.
    this.ownVersion = readDocumentVersion(document);
    if (!this.ownVersion) return;
    this.ladder = new ReminderLadder(this.ownVersion, this.storage('local'));
    this.checkLastAttempt(this.ownVersion);
    document.addEventListener('visibilitychange', this.checkOnReturn, { signal });
    window.addEventListener('online', this.checkOnReturn, { signal });
    this.schedule();
  }

  registerInlineHost(): () => void {
    this.inlineHosts.update((n) => n + 1);
    return () => this.inlineHosts.update((n) => n - 1);
  }

  /** «Recordarme más tarde», la X o dejar pasar el aviso: las tres cosas son lo mismo. */
  later(): void {
    this.ladder?.snooze(Date.now());
    this.hide();
    this.schedule();
  }

  /** Mientras la persona está sobre el aviso no se retira solo. */
  hold(active: boolean): void {
    clearTimeout(this.hideTimer);
    const kind = this.current()?.kind;
    if (!active && (kind === 'available' || kind === 'message')) this.startHideTimer();
  }

  /** Vuelve a abrir la pantalla que falló por la conexión; si ya se intentó, recarga la página. */
  async retrySection(): Promise<void> {
    const notice = this.current();
    if (notice?.kind !== 'section-failed') return;
    if (notice.retried || !notice.url) {
      this.current.set({ kind: 'updating' });
      if (!(await this.work.waitForMutations(SAVING_WAIT_MS))) return this.postpone(STILL_SAVING);
      if (!this.warnAboutLoss(notice.url, false)) this.reload(notice.url);
      return;
    }
    this.retriedUrl = notice.url;
    this.hide();
    await this.router.navigateByUrl(notice.url).catch(() => undefined);
  }

  /** La persona leyó qué se pierde y aceptó. */
  async acceptLoss(): Promise<void> {
    const notice = this.current();
    if (notice?.kind !== 'confirm') return;
    if (notice.update) return this.update(true);
    this.work.preserve();
    this.reload(notice.url);
  }

  /**
   * Baja la versión nueva y recarga en la misma pantalla. `force` = ya aceptó lo que se pierde.
   */
  async update(force = false): Promise<void> {
    const notice = this.current();
    if (!this.ownVersion || notice?.kind === 'updating') return;
    const url = notice && 'url' in notice ? notice.url : null;
    clearTimeout(this.hideTimer);
    this.current.set({ kind: 'updating' });

    if (!(await this.work.waitForMutations(SAVING_WAIT_MS))) {
      return this.postpone(STILL_SAVING);
    }
    if (!force && this.warnAboutLoss(url, true)) return;
    // Era solo la revisión previa: la copia que cruza la recarga se escribe al final.
    this.work.discardPreserved();

    const shell = await this.probe.confirmNewVersion(this.ownVersion, CHUNK_CONFIRM_DELAY_MS);
    if (!shell || !(await this.probe.download(shell))) {
      return this.postpone(
        'No pudimos bajar la actualización. Revisa tu conexión; puedes seguir usando Vendix.',
      );
    }
    // La descarga pudo tardar y la persona siguió trabajando: se revisa otra vez.
    if (!(await this.work.waitForMutations(SAVING_WAIT_MS))) {
      return this.postpone(STILL_SAVING);
    }
    if (!force && this.warnAboutLoss(url, true)) return;
    if (force) this.work.preserve();
    this.reload(url, shell.version);
  }

  /** Falló la descarga de una parte de la app. Nunca deja la pantalla en blanco ni trabada. */
  reportChunkFailure(error: unknown, url: string | null = null): void {
    if (!this.started) return;
    if (typeof error === 'object' && error !== null) {
      if (this.handledErrors.has(error)) return;
      this.handledErrors.add(error);
    }
    if (this.current()?.kind === 'updating') return;
    void this.resolveChunkFailure(url);
  }

  private async resolveChunkFailure(url: string | null): Promise<void> {
    const shell =
      this.ownVersion && !isCommercialPage(window.location)
        ? await this.probe.confirmNewVersion(this.ownVersion, CHUNK_CONFIRM_DELAY_MS)
        : null;
    if (this.current()?.kind === 'updating') return;
    clearTimeout(this.hideTimer);
    if (!shell) {
      const retried = this.retriedUrl !== null && this.retriedUrl === url;
      this.retriedUrl = null;
      this.current.set({ kind: 'section-failed', url, retried });
      return;
    }
    // Una sola recarga automática por versión, y solo si no hay nada a medias.
    if (!this.work.hasWork() && this.markAutoReloaded(shell.version)) {
      this.current.set({ kind: 'updating' });
      if ((await this.probe.download(shell)) && !this.work.hasWork()) {
        this.reload(url, shell.version);
        return;
      }
    }
    this.current.set({ kind: 'section-updated', url });
  }

  private warnAboutLoss(url: string | null, update: boolean): boolean {
    const lost = this.work.preserve();
    if (!lost.length) return false;
    this.work.discardPreserved();
    this.current.set({ kind: 'confirm', lost, url, update });
    return true;
  }

  private reload(url: string | null, to?: string): void {
    if (this.ownVersion && to) {
      this.writeSession(ATTEMPT_KEY, { from: this.ownVersion, to, at: Date.now() });
    }
    this.reloadAccepted = true;
    this.current.set({ kind: 'updating' });
    setTimeout(() => {
      this.reloadAccepted = false;
      this.postpone('No se pudo recargar. Puedes seguir usando Vendix.');
    }, RELOAD_GIVE_UP_MS);
    // El router no ve la mesa del QR: sin esto la recarga sacaría al comensal de ella.
    this.navigate(url && this.mesaUrl.withVisit(url));
  }

  /** Aparte para poder probarlo sin recargar el navegador de pruebas. */
  protected navigate(url: string | null): void {
    const target = url ? new URL(url, window.location.origin) : null;
    const here = window.location;
    if (target && target.pathname + target.search !== here.pathname + here.search) {
      here.assign(target.href);
    } else {
      here.reload();
    }
  }

  /** ¿La recarga trajo la versión nueva? Si no, se dice y se sigue: nunca se recarga en bucle. */
  private checkLastAttempt(own: string): void {
    const attempt = this.readSession<{ from: string; to: string; at: number }>(ATTEMPT_KEY);
    this.storage('session')?.removeItem(ATTEMPT_KEY);
    if (!attempt || !isVersionId(attempt.from) || Date.now() - attempt.at > ATTEMPT_TTL_MS) return;
    if (attempt.from === own) {
      this.postpone('La actualización todavía no se pudo aplicar. Puedes seguir usando Vendix; te avisamos más tarde.');
    } else {
      this.toast.success('Ya tienes la versión más reciente de Vendix.');
    }
  }

  private postpone(text: string): void {
    this.work.discardPreserved();
    this.ladder?.snooze(Date.now());
    this.current.set({ kind: 'message', text });
    this.startHideTimer();
    this.schedule();
  }

  private readonly checkOnReturn = (): void => {
    if (document.hidden) {
      clearTimeout(this.pollTimer);
      return;
    }
    if (Date.now() - this.lastCheckAt < RETURN_THROTTLE_MS) this.schedule();
    else void this.check();
  };

  private schedule(delay?: number): void {
    clearTimeout(this.pollTimer);
    if (!this.ladder || document.hidden) return;
    const now = Date.now();
    const nextAt = this.ladder.read(now)?.nextAt ?? 0;
    const poll = POLL_MIN_MS + Math.random() * POLL_SPREAD_MS;
    // Con un recordatorio pendiente no hace falta consultar antes de que toque.
    const wait = delay ?? (nextAt > now ? nextAt - now : poll);
    // Tope de 6 h: un temporizador más largo que ~24 días se dispararía de inmediato.
    this.pollTimer = setTimeout(() => void this.check(), Math.min(wait, 6 * 60 * 60_000));
  }

  private async check(): Promise<void> {
    if (this.checking || !this.ownVersion || !this.ladder) return;
    if (document.hidden || this.current() || !this.ladder.isDue(Date.now()) || isCommercialPage(window.location)) {
      this.schedule();
      return;
    }
    if (this.dialogBlocks()) {
      this.schedule(DIALOG_RETRY_MS);
      return;
    }
    this.checking = true;
    this.lastCheckAt = Date.now();
    let retryIn: number | undefined;
    try {
      const shell = navigator.onLine
        ? await this.probe.confirmNewVersion(this.ownVersion, CONFIRM_DELAY_MS)
        : null;
      if (shell) retryIn = await this.showAvailable();
    } finally {
      this.checking = false;
      this.schedule(retryIn);
    }
  }

  /** Muestra el aviso si esta pestaña toma el turno. Devuelve en cuánto reintentar si hay un diálogo abierto. */
  private async showAvailable(): Promise<number | undefined> {
    if (this.dialogBlocks()) return DIALOG_RETRY_MS;
    if (document.hidden || this.current()) return undefined;
    if (!(await this.claimTurn())) return undefined;
    this.current.set({ kind: 'available' });
    this.startHideTimer();
    return undefined;
  }

  /** Con un diálogo abierto (cobro, variantes) el aviso espera un rato. */
  private dialogBlocks(): boolean {
    if (this.work.openDialogs().length === 0) {
      this.dialogWaitSince = 0;
      return false;
    }
    this.dialogWaitSince ||= Date.now();
    return Date.now() - this.dialogWaitSince < DIALOG_MAX_WAIT_MS;
  }

  private async claimTurn(): Promise<boolean> {
    const claim = () => this.ladder?.claim(Date.now()) ?? false;
    // El candado evita que dos ventanas visibles tomen el turno a la vez.
    return navigator.locks ? navigator.locks.request(REMINDER_LOCK, claim) : claim();
  }

  private startHideTimer(): void {
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => this.later(), NOTICE_VISIBLE_MS);
  }

  private hide(): void {
    clearTimeout(this.hideTimer);
    this.current.set(null);
  }

  private readonly skipAcceptedPrompt = (event: Event): void => {
    if (this.reloadAccepted) event.stopImmediatePropagation();
  };

  /** Dentro de un iframe no hay avisos: si falta una parte de la app, se recarga una sola vez. */
  private readonly reloadEmbeddedOnce = (event: PromiseRejectionEvent): void => {
    if (!isChunkLoadError(event.reason) || this.readSession(EMBEDDED_RELOAD_KEY)) return;
    if (this.writeSession(EMBEDDED_RELOAD_KEY, 1)) this.navigate(null);
  };

  /** Vistas previas dentro de un iframe y páginas abiertas desde la app móvil. */
  private isEmbedded(): boolean {
    return window.self !== window.top || 'ReactNativeWebView' in window;
  }

  /** true si es la primera recarga automática hacia esa versión en esta pestaña. */
  private markAutoReloaded(version: string): boolean {
    const done = this.readSession<string[]>(AUTO_RELOADED_KEY) ?? [];
    if (!Array.isArray(done) || done.includes(version)) return false;
    // Si no se puede anotar, no se recarga: sin la marca podría repetirse.
    return this.writeSession(AUTO_RELOADED_KEY, [...done.slice(-9), version]);
  }

  private storage(kind: 'local' | 'session'): Storage | null {
    try {
      return kind === 'local' ? window.localStorage : window.sessionStorage;
    } catch {
      return null;
    }
  }

  private readSession<T>(key: string): T | null {
    try {
      return JSON.parse(this.storage('session')?.getItem(key) ?? 'null') as T | null;
    } catch {
      return null;
    }
  }

  private writeSession(key: string, value: unknown): boolean {
    try {
      const store = this.storage('session');
      store?.setItem(key, JSON.stringify(value));
      return store !== null;
    } catch {
      return false;
    }
  }
}
