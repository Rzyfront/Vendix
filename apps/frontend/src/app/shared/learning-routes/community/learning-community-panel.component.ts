import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  model,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription, finalize } from 'rxjs';
import { parseApiError } from '../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../components/button/button.component';
import { DialogService } from '../../components/dialog/dialog.service';
import { IconComponent } from '../../components/icon/icon.component';
import {
  ScrollableTab,
  ScrollableTabsComponent,
} from '../../components/scrollable-tabs/scrollable-tabs.component';
import { SpinnerComponent } from '../../components/spinner/spinner.component';
import { ToastService } from '../../components/toast/toast.service';
import { PanelDatePipe } from '../../pipes/panel-date.pipe';
import { prefersReducedMotion } from '../../utils/panel-reading.util';
import { LEARNING_LIMITS, LearningCommunity } from '../learning-routes.contract';
import { LearningCommunityService } from './learning-community.service';
import { LearningStarsComponent } from './learning-stars.component';

export type LearningCommunityTab = 'comments' | 'ask';

/**
 * Panel de una ruta: calificación, comentarios y preguntas (QUI-1503). Lo que escriben
 * otras personas se pinta siempre como texto, con su alias y nada más.
 *
 * El visor lo monta al lado de la diapositiva:
 * `<app-learning-community-panel [routeId]="id" [slideKey]="key" [slideTitle]="title" />`
 */
@Component({
  selector: 'app-learning-community-panel',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    LearningStarsComponent,
    PanelDatePipe,
    ScrollableTabsComponent,
    SpinnerComponent,
  ],
  templateUrl: './learning-community-panel.component.html',
  host: { class: 'block' },
})
export class LearningCommunityPanelComponent {
  private readonly api = inject(LearningCommunityService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly routeId = input.required<number>();
  /** Diapositiva en pantalla: la pregunta queda unida a ella. */
  readonly slideKey = input<string | null>(null);
  readonly slideTitle = input<string | null>(null);
  /** Pregunta que se abre y se resalta (la del aviso). */
  readonly focusQuestion = input<string | null>(null);
  readonly tab = model<LearningCommunityTab>('comments');

  protected readonly limits = LEARNING_LIMITS;
  protected readonly tabs: ScrollableTab[] = [
    { id: 'comments', label: 'Comentarios', icon: 'message-circle' },
    { id: 'ask', label: 'Preguntar', icon: 'help-circle' },
  ];
  protected readonly panelId = `learning-community-${Math.random().toString(36).slice(2, 9)}`;

  protected readonly data = signal<LearningCommunity | null>(null);
  protected readonly loadError = signal<string | null>(null);
  protected readonly loadingMore = signal(false);
  protected readonly rating = signal(false);
  protected readonly removing = signal<string | null>(null);

  protected readonly comment = signal('');
  protected readonly commentError = signal<string | null>(null);
  protected readonly commenting = signal(false);

  protected readonly question = signal('');
  protected readonly questionError = signal<string | null>(null);
  protected readonly asking = signal(false);
  protected readonly asked = signal(false);
  private readonly refreshing = signal(false);

  protected readonly average = computed(() => {
    const rating = this.data()?.rating;
    return rating?.average == null
      ? null
      : rating.average.toLocaleString('es-CO', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  });
  protected readonly ratingCount = computed(() => {
    const count = this.data()?.rating.count ?? 0;
    return count === 1 ? '1 calificación' : `${count.toLocaleString('es-CO')} calificaciones`;
  });
  protected readonly missingQuestion = computed(() => {
    const id = this.focusQuestion();
    const data = this.data();
    return (
      !!id && !!data && !this.refreshing() && !data.questions.some((item) => item.id === id)
    );
  });

  private loading?: Subscription;
  private refresh?: Subscription;

  constructor() {
    effect(() => {
      this.routeId();
      untracked(() => this.load());
    });
    effect(() => {
      const id = this.focusQuestion();
      if (!id) return;
      untracked(() => {
        this.tab.set('ask');
        this.refreshQuestion(id);
      });
    });
    effect(() => {
      const id = this.focusQuestion();
      if (id && this.data()?.questions.some((item) => item.id === id)) {
        untracked(() => this.revealQuestion(id));
      }
    });
  }

  protected load(): void {
    this.loading?.unsubscribe();
    this.refresh?.unsubscribe();
    this.data.set(null);
    this.loadError.set(null);
    this.loading = this.api
      .get(this.routeId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => this.data.set(data),
        error: (error) => this.loadError.set(parseApiError(error).userMessage),
      });
  }

  /**
   * El aviso llegó con el panel ya abierto: trae las preguntas si falta esa o su respuesta,
   * sin tocar los comentarios ni lo que se está escribiendo.
   */
  private refreshQuestion(id: string): void {
    const data = this.data();
    if (!data || data.questions.some((item) => item.id === id && item.answer)) return;
    const routeId = this.routeId();
    this.refresh?.unsubscribe();
    this.refreshing.set(true);
    this.refresh = this.api
      .get(routeId)
      .pipe(
        finalize(() => this.refreshing.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: ({ questions }) => this.patch(routeId, () => ({ questions })),
        error: (error) => this.toast.error(parseApiError(error).userMessage),
      });
  }

  protected selectTab(id: string): void {
    this.tab.set(id as LearningCommunityTab);
  }

  protected loadMore(): void {
    const cursor = this.data()?.next_cursor;
    if (!cursor || this.loadingMore()) return;
    const routeId = this.routeId();
    this.loadingMore.set(true);
    this.api
      .get(routeId, cursor)
      .pipe(
        finalize(() => this.loadingMore.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (page) =>
          this.patch(routeId, (data) => {
            const known = new Set(data.comments.map((item) => item.id));
            return {
              comments: [...data.comments, ...page.comments.filter((item) => !known.has(item.id))],
              next_cursor: page.next_cursor,
            };
          }),
        error: (error) => this.toast.error(parseApiError(error).userMessage),
      });
  }

  protected rate(stars: number): void {
    if (this.rating() || this.data()?.my_stars === stars) return;
    const routeId = this.routeId();
    this.rating.set(true);
    this.api
      .rate(routeId, stars)
      .pipe(
        finalize(() => this.rating.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (rating) =>
          this.patch(routeId, (data) => ({
            rating,
            my_stars: stars,
            comments: data.comments.map((item) => (item.mine ? { ...item, stars } : item)),
          })),
        error: (error) => this.toast.error(parseApiError(error).userMessage),
      });
  }

  protected sendComment(): void {
    const body = this.comment().trim();
    if (!body || this.commenting()) return;
    const routeId = this.routeId();
    this.commenting.set(true);
    this.commentError.set(null);
    this.api
      .comment(routeId, body)
      .pipe(
        finalize(() => this.commenting.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (comment) => {
          this.comment.set('');
          this.patch(routeId, (data) => ({ comments: [comment, ...data.comments] }));
        },
        error: (error) => this.commentError.set(parseApiError(error).userMessage),
      });
  }

  protected async removeComment(id: string): Promise<void> {
    const routeId = this.routeId();
    const confirmed = await this.dialog.confirm({
      title: 'Borrar comentario',
      message: 'Dejará de verse en todas las tiendas. No se puede deshacer.',
      confirmText: 'Borrar',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed || this.removing()) return;
    this.removing.set(id);
    this.api
      .removeComment(routeId, id)
      .pipe(
        finalize(() => this.removing.set(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: () =>
          this.patch(routeId, (data) => ({
            comments: data.comments.filter((item) => item.id !== id),
          })),
        error: (error) => this.toast.error(parseApiError(error).userMessage),
      });
  }

  protected sendQuestion(): void {
    const body = this.question().trim();
    if (!body || this.asking()) return;
    const routeId = this.routeId();
    this.asking.set(true);
    this.asked.set(false);
    this.questionError.set(null);
    this.api
      .ask(routeId, body, this.slideKey())
      .pipe(
        finalize(() => this.asking.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (question) => {
          this.question.set('');
          this.asked.set(true);
          this.patch(routeId, (data) => ({ questions: [question, ...data.questions] }));
        },
        error: (error) => this.questionError.set(parseApiError(error).userMessage),
      });
  }

  protected textOf(event: Event): string {
    return (event.target as HTMLTextAreaElement).value;
  }

  /** Primera letra del alias, para el círculo. */
  protected initial(alias: string): string {
    return alias.charAt(0).toUpperCase();
  }

  /** Si mientras tanto se abrió otra ruta, la respuesta ya no aplica. */
  private patch(
    routeId: number,
    change: (data: LearningCommunity) => Partial<LearningCommunity>,
  ): void {
    if (routeId !== this.routeId()) return;
    this.data.update((data) => data && { ...data, ...change(data) });
  }

  private revealed: string | null = null;
  private revealQuestion(id: string): void {
    if (this.revealed === id) return;
    this.revealed = id;
    afterNextRender(
      () =>
        this.host.nativeElement
          .querySelector(`[data-question="${CSS.escape(id)}"]`)
          ?.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' }),
      { injector: this.injector },
    );
  }
}
