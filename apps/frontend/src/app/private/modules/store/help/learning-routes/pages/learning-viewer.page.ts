import { CdkTrapFocus } from '@angular/cdk/a11y';
import { DOCUMENT, NgComponentOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { catchError, forkJoin, map, of, type Observable } from 'rxjs';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { SpinnerComponent } from '../../../../../../shared/components/spinner/spinner.component';
import type { LearningExamResult } from '../../../../../../shared/learning-routes/learning-routes.contract';
import { LearningRoutesService } from '../../../../../../shared/learning-routes/learning-routes.service';
import {
  LEARNING_VIEWER_PANEL,
  type LearningViewerPanelInputs,
} from '../../../../../../shared/learning-routes/learning-viewer-panel';
import { FullscreenService } from '../../../../../../shared/services/fullscreen.service';
import { PanelHistoryService } from '../../../../../../shared/services/panel-history.service';
import { panelReading } from '../../../../../../shared/utils/panel-reading.util';
import { LearningPathsService } from '../../learning-paths/services/learning-paths.service';
import { LearningExamComponent } from '../components/learning-exam.component';
import { LearningSlideComponent } from '../components/learning-slide.component';
import { LearningPlayerStore } from '../state/learning-player.store';
import {
  minutesLabel,
  playerFromRoute,
  playerFromSeries,
  type PlayerRoute,
  type PlayerSource,
} from '../state/player-route';
import { ProgressSaver } from '../state/progress-saver';
import { LEARNING_ROUTES_URL, nextRoute, routeSections, type RouteCardView } from '../state/route-cards';

const INTERACTIVE = 'button, a, input, textarea, select, video, iframe, [contenteditable]';
/** Desde aquí un gesto es deslizar y no tocar. */
const DRAG_START_PX = 10;
const WIDE = '(min-width: 1100px)';
const PHONE_UPRIGHT = '(orientation: portrait) and (max-width: 639px)';

/** El iPhone no abre páginas a pantalla completa, solo un video propio. */
type PhoneVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void };

interface Gesture {
  id: number;
  x: number;
  y: number;
  at: number;
  dragging: boolean;
}

/**
 * El visor a pantalla completa. Se cuelga de `body` para quedar por encima del panel
 * (menú, encabezado y avisos), y por debajo de ventanas y notificaciones.
 */
@Component({
  selector: 'app-learning-viewer-page',
  standalone: true,
  imports: [
    CdkTrapFocus,
    IconComponent,
    LearningExamComponent,
    LearningSlideComponent,
    NgComponentOutlet,
    SpinnerComponent,
  ],
  providers: [ProgressSaver, LearningPlayerStore],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown)': 'onKey($event)',
    '(document:visibilitychange)': 'onVisibility()',
    '(window:pagehide)': 'player.leave()',
  },
  templateUrl: './learning-viewer.page.html',
  styleUrls: ['../components/viewer-buttons.scss', './learning-viewer.page.scss'],
})
export class LearningViewerPage {
  protected readonly player = inject(LearningPlayerStore);
  protected readonly saver = inject(ProgressSaver);
  protected readonly panel = inject(LEARNING_VIEWER_PANEL, { optional: true });
  private readonly routes = inject(LearningRoutesService);
  private readonly paths = inject(LearningPathsService);
  private readonly history = inject(PanelHistoryService);
  private readonly router = inject(Router);
  private readonly activated = inject(ActivatedRoute);
  private readonly document = inject(DOCUMENT);
  private readonly fullscreen = inject(FullscreenService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly stage = viewChild<ElementRef<HTMLElement>>('stage');
  private readonly mainAction = viewChild<ElementRef<HTMLElement>>('mainAction');

  private readonly source: PlayerSource =
    this.activated.snapshot.data['source'] === 'videos' ? 'videos' : 'slides';
  private readonly id = toSignal(
    this.activated.paramMap.pipe(map((params) => Number(params.get('id')))),
    { initialValue: 0 },
  );
  private readonly systemStill =
    this.document.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;

  protected readonly state = signal<'loading' | 'error' | 'ready'>('loading');
  protected readonly panelOpen = signal(
    this.document.defaultView?.matchMedia?.(WIDE)?.matches === true,
  );
  /** Una vez abierto se queda: cerrarlo no borra lo que se estaba escribiendo. */
  protected readonly panelMounted = signal(this.panelOpen());
  protected readonly indexOpen = signal(false);
  protected readonly examOffered = signal(true);
  protected readonly examResult = signal<LearningExamResult | null>(null);
  protected readonly suggestion = signal<RouteCardView | null>(null);
  protected readonly drag = signal<number | null>(null);
  /** La última vez se pasó deslizando: la diapositiva ya venía a la vista. */
  protected readonly swiped = signal(false);
  private gesture: Gesture | null = null;

  protected readonly still = computed(() => this.systemStill || panelReading().reduced_motion);
  protected readonly route = this.player.route;
  /** La actual y sus vecinas: la siguiente ya está cargada cuando se llega a ella. */
  protected readonly visible = computed(() =>
    this.player
      .slides()
      .map((slide, index) => ({ slide, index }))
      .filter(({ index }) => Math.abs(index - this.player.index()) <= 1),
  );
  protected readonly hasPanel = computed(() => !!this.panel && this.route()?.source === 'slides');
  protected readonly panelInputs = computed((): LearningViewerPanelInputs => {
    const slide = this.player.slide();
    return {
      routeId: this.route()?.id ?? 0,
      slideKey: slide?.key ?? null,
      slideTitle: slide?.title ?? null,
    };
  });
  /** Series: videos que no se vieron completos. */
  protected readonly unwatched = computed(() =>
    this.route()?.source === 'videos'
      ? this.player.slides().filter((slide) => !this.player.watched().has(slide.key)).length
      : 0,
  );
  protected readonly canMarkWatched = computed(() => {
    const slide = this.player.slide();
    return this.route()?.source === 'videos' && !!slide && !this.player.watched().has(slide.key);
  });
  /** Hay algo que leer además del video que se está viendo. */
  protected readonly hasText = computed(() => {
    const watching = this.player.watchingId();
    return (
      watching !== null &&
      !!this.player
        .slide()
        ?.content.blocks.some((block) => block.type !== 'video' || block.video?.id !== watching)
    );
  });
  private readonly pageFullscreen = this.fullscreen.isFullscreenSupported();
  protected readonly isFullscreen = this.fullscreen.isFullscreenSignal.asReadonly();
  protected readonly canFullscreen = computed(() => {
    if (this.pageFullscreen) return true;
    const segment = this.player.segment();
    return (
      this.player.watchingId() !== null &&
      segment?.kind === 'video' &&
      segment.video.video_source === 'DIRECT_S3' &&
      'webkitEnterFullscreen' in HTMLVideoElement.prototype
    );
  });
  /** La abrió este visor: al salir la cierra, y respeta la que ya estaba puesta. */
  private openedFullscreen = false;
  /** Este visor acostó la pantalla para un video horizontal. */
  private laidDown = false;
  protected readonly remaining = computed(() => minutesLabel(this.player.remainingSeconds()));
  protected readonly minutes = minutesLabel;

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    afterNextRender(() => this.document.body.appendChild(host));
    this.destroyRef.onDestroy(() => {
      host.remove();
      if (this.openedFullscreen) void this.fullscreen.exitFullscreen().catch(() => undefined);
    });

    // Otra ruta en el mismo visor («Sigue con»): guarda esta y abre la nueva.
    effect(() => {
      const id = this.id();
      untracked(() => this.load(id));
    });
    // El botón principal de cada momento recibe el foco: se sigue solo con el teclado.
    effect(() => {
      this.player.phase();
      this.state();
      untracked(() =>
        afterNextRender(() => this.mainAction()?.nativeElement.focus({ preventScroll: true }), {
          injector: this.injector,
        }),
      );
    });
    effect(() => {
      if (this.player.phase() === 'finished') untracked(() => this.suggest());
    });
    // Lo que sigue no es un video horizontal: el celular vuelve a girar libremente.
    effect(() => {
      const video = this.player.phase() === 'playing' ? this.player.videoId() : null;
      if (video === null || this.player.isTall(video)) untracked(() => this.standUp());
    });
  }

  protected load(id = this.id()): void {
    this.player.close();
    this.state.set('loading');
    this.suggestion.set(null);
    this.indexOpen.set(false);
    this.panelMounted.set(this.panelOpen());
    this.examOffered.set(true);
    if (!Number.isInteger(id) || id < 1) {
      this.state.set('error');
      return;
    }
    const request: Observable<PlayerRoute> =
      this.source === 'videos'
        ? this.paths.get(id).pipe(map(playerFromSeries))
        : this.routes.get(id).pipe(map(playerFromRoute));
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (route) => {
        if (id !== this.id()) return;
        if (!route.slides.length) {
          this.state.set('error');
          return;
        }
        this.player.open(route);
        this.examResult.set(route.exam_result);
        this.state.set('ready');
      },
      error: () => id === this.id() && this.state.set('error'),
    });
  }

  protected close(): void {
    this.history.back(LEARNING_ROUTES_URL);
  }

  protected openSuggestion(card: RouteCardView): void {
    // Reemplaza la entrada: «Atrás» vuelve a las rutas, no a la que ya terminó.
    void this.router.navigateByUrl(card.link, { replaceUrl: true });
  }

  protected resume(): void {
    this.swiped.set(false);
    this.player.start(this.route()?.resume ?? undefined);
  }

  protected begin(): void {
    this.swiped.set(false);
    this.examOffered.set(true);
    this.player.start();
  }

  protected go(step: 1 | -1): void {
    this.swiped.set(false);
    if (step > 0) this.player.next();
    else this.player.previous();
  }

  protected jump(index: number): void {
    this.indexOpen.set(false);
    this.swiped.set(false);
    this.player.jump(index);
    // El foco vuelve al botón principal: el índice donde estaba ya no existe.
    this.mainAction()?.nativeElement.focus({ preventScroll: true });
  }

  protected closeExam(result: LearningExamResult | null): void {
    if (result) {
      this.examResult.set(result);
      this.examOffered.set(false);
    }
    this.player.phase.set('finished');
  }

  protected togglePanel(): void {
    const open = !this.panelOpen();
    this.panelOpen.set(open);
    if (open) this.panelMounted.set(true);
    // En celular la hoja tapa la lección: se pausa para no perderse nada.
    if (open && !this.document.defaultView?.matchMedia?.(WIDE)?.matches) this.player.pause();
  }

  protected async toggleFullscreen(): Promise<void> {
    try {
      if (!this.pageFullscreen) {
        // Solo el de turno: las diapositivas vecinas también tienen su video montado.
        this.stage()
          ?.nativeElement.querySelector<PhoneVideo>('.lv-turn video')
          ?.webkitEnterFullscreen?.();
        return;
      }
      const opening = !this.isFullscreen();
      // Toda la página y no solo el visor: así los avisos y ventanas se siguen viendo.
      await this.fullscreen.toggleFullscreen();
      this.openedFullscreen = opening;
      if (opening) await this.layDown();
    } catch {
      // El navegador no lo permitió: la lección sigue igual.
    }
  }

  /** Con el celular parado, un video horizontal se acuesta para llenar la pantalla. */
  private async layDown(): Promise<void> {
    const watching = this.player.watchingId();
    if (watching === null || this.player.isTall(watching)) return;
    const view = this.document.defaultView;
    if (!view?.matchMedia?.(PHONE_UPRIGHT)?.matches) return;
    const orientation = view.screen.orientation as ScreenOrientation & {
      lock?: (to: 'landscape') => Promise<void>;
    };
    if (!orientation?.lock) return;
    this.laidDown = true;
    await orientation.lock('landscape');
  }

  private standUp(): void {
    if (!this.laidDown) return;
    this.laidDown = false;
    this.document.defaultView?.screen.orientation.unlock();
  }

  /** Al escribir se pausa: la pregunta queda en la diapositiva que la motivó. */
  protected onPanelFocus(event: FocusEvent): void {
    if ((event.target as Element).closest('textarea')) this.player.pause();
  }

  protected offset(index: number): string {
    return `translate3d(calc(${(index - this.player.index()) * 100}% + ${this.drag() ?? 0}px), 0, 0)`;
  }

  /** Cuánto se llena cada raya de arriba. */
  protected fill(index: number): string {
    const current = this.player.index();
    const ratio = index < current ? 1 : index > current ? 0 : this.player.slideRatio();
    return `scaleX(${ratio})`;
  }

  // ── Toque, deslizar y teclado ─────────────────────────────────────────────

  protected onDown(event: PointerEvent): void {
    if (this.player.phase() !== 'playing' || event.button !== 0 || !event.isPrimary) return;
    if ((event.target as Element).closest(INTERACTIVE)) return;
    if (this.indexOpen()) {
      this.indexOpen.set(false);
      return;
    }
    this.gesture = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      at: event.timeStamp,
      dragging: false,
    };
  }

  protected onMove(event: PointerEvent): void {
    const gesture = this.gesture;
    if (!gesture || gesture.id !== event.pointerId || event.pointerType === 'mouse') return;
    const dx = event.clientX - gesture.x;
    if (!gesture.dragging) {
      if (Math.abs(dx) < DRAG_START_PX || Math.abs(dx) < Math.abs(event.clientY - gesture.y)) return;
      gesture.dragging = true;
      this.stage()?.nativeElement.setPointerCapture?.(event.pointerId);
    }
    // En la primera hacia atrás cede apenas: se siente que no hay más.
    this.drag.set(dx > 0 && this.player.index() === 0 ? dx / 4 : dx);
  }

  protected onUp(event: PointerEvent): void {
    const gesture = this.gesture;
    this.gesture = null;
    if (!gesture || gesture.id !== event.pointerId) return;
    const box = this.stage()?.nativeElement.getBoundingClientRect();
    const width = box?.width || 1;
    const dx = event.clientX - gesture.x;
    if (gesture.dragging) {
      this.drag.set(null);
      const quick = Math.abs(dx) / Math.max(1, event.timeStamp - gesture.at) > 0.4;
      if (Math.abs(dx) < width / 4 && !quick) return;
      this.swiped.set(true);
      if (dx < 0) this.player.next();
      else if (this.player.index() > 0) this.player.previous();
      return;
    }
    if (Math.hypot(dx, event.clientY - gesture.y) > DRAG_START_PX) return;
    const place = (event.clientX - (box?.left ?? 0)) / width;
    if (place < 0.25) this.go(-1);
    else if (place > 0.75) this.go(1);
    else this.player.toggle();
  }

  protected onCancel(): void {
    this.gesture = null;
    this.drag.set(null);
  }

  protected onKey(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('input, textarea, select, [contenteditable], [data-vendix-modal-wrapper]'))
      return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (this.indexOpen()) this.indexOpen.set(false);
      else if (this.hasPanel() && this.panelOpen() && target?.closest('.lv-panel')) this.togglePanel();
      else this.close();
      return;
    }
    if (this.player.phase() !== 'playing' || this.indexOpen()) return;
    // Espacio y flechas sobre un control son de ese control.
    if (event.key === ' ' && target?.closest('button, a, video')) return;
    if (target?.closest('video, .lv-panel')) return;
    const actions: Record<string, (() => void) | undefined> = {
      ArrowRight: () => this.go(1),
      PageDown: () => this.go(1),
      ArrowLeft: () => this.go(-1),
      PageUp: () => this.go(-1),
      ' ': () => this.player.toggle(),
      k: () => this.player.toggle(),
      r: () => this.player.repeat(),
      m: () => this.player.toggleMuted(),
      c: () => this.player.toggleCaptions(),
    };
    const action = actions[event.key.length === 1 ? event.key.toLowerCase() : event.key];
    if (!action) return;
    event.preventDefault();
    if (!event.repeat) action();
  }

  protected onVisibility(): void {
    if (this.document.visibilityState === 'hidden') this.player.leave();
  }

  private suggest(): void {
    const current = this.route();
    if (!current) return;
    const link = `${LEARNING_ROUTES_URL}/${current.source === 'videos' ? 'videos/' : ''}${current.id}`;
    forkJoin({
      list: this.routes.list(),
      series: this.paths.list().pipe(catchError(() => of([]))),
    })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ list, series }) => {
          if (this.route() === current)
            this.suggestion.set(nextRoute(routeSections(list, series ?? []), link));
        },
        // Sin sugerencia igual se puede volver a las rutas.
        error: () => this.suggestion.set(null),
      });
  }
}
