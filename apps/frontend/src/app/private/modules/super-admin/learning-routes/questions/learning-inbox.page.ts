import { Component, DestroyRef, computed, effect, inject, signal, untracked } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { Subscription, finalize, map } from 'rxjs';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { AlertBannerComponent } from '../../../../../shared/components/alert-banner/alert-banner.component';
import { BadgeComponent } from '../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { EmptyStateComponent } from '../../../../../shared/components/empty-state/empty-state.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { PaginationComponent } from '../../../../../shared/components/pagination/pagination.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../shared/components/selector/selector.component';
import { SpinnerComponent } from '../../../../../shared/components/spinner/spinner.component';
import {
  StickyHeaderComponent,
  StickyHeaderTab,
} from '../../../../../shared/components/sticky-header/sticky-header.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { LearningCommunityAdminService } from '../../../../../shared/learning-routes/community/learning-community-admin.service';
import { LearningStarsComponent } from '../../../../../shared/learning-routes/community/learning-stars.component';
import {
  LearningCommentAdminItem,
  LearningQuestionInboxItem,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import { PanelDatePipe } from '../../../../../shared/pipes/panel-date.pipe';
import { LearningQuestionCardComponent, type AnswerInProgress } from './learning-question-card.component';

type InboxTab = 'pending' | 'answered' | 'hidden' | 'comments';
const PAGE_SIZE = 20;

/** Bandeja «Preguntas» de Súper Admin, con los comentarios de las rutas (QUI-1503). */
@Component({
  selector: 'app-learning-inbox-page',
  standalone: true,
  imports: [
    AlertBannerComponent,
    BadgeComponent,
    ButtonComponent,
    EmptyStateComponent,
    IconComponent,
    LearningQuestionCardComponent,
    LearningStarsComponent,
    PaginationComponent,
    PanelDatePipe,
    SelectorComponent,
    SpinnerComponent,
    StickyHeaderComponent,
  ],
  templateUrl: './learning-inbox.page.html',
})
export class LearningInboxPage {
  private readonly api = inject(LearningCommunityAdminService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);

  /** Pregunta del aviso: se muestra sola hasta que se pida ver todas. */
  protected readonly only = toSignal(
    this.route.queryParamMap.pipe(map((params) => params.get('pregunta'))),
    { initialValue: this.route.snapshot.queryParamMap.get('pregunta') },
  );

  protected readonly tabs: StickyHeaderTab[] = [
    { id: 'pending', label: 'Nuevas' },
    { id: 'answered', label: 'Respondidas' },
    { id: 'hidden', label: 'Ocultas' },
    { id: 'comments', label: 'Comentarios' },
  ];
  protected readonly limit = PAGE_SIZE;
  protected readonly tab = signal<InboxTab>('pending');
  protected readonly routeFilter = signal<number | null>(null);
  protected readonly page = signal(1);

  protected readonly drafts = new Map<string, AnswerInProgress>();
  protected readonly questions = signal<LearningQuestionInboxItem[]>([]);
  protected readonly comments = signal<LearningCommentAdminItem[]>([]);
  protected readonly total = signal(0);
  protected readonly loading = signal(true);
  protected readonly loadError = signal<string | null>(null);
  /** Con algo en pantalla, un error de carga no lo quita: ahí puede haber una respuesta a medias. */
  protected readonly hasItems = computed(
    () =>
      (this.tab() === 'comments' && !this.only() ? this.comments() : this.questions()).length > 0,
  );
  protected readonly changingComment = signal<string | null>(null);

  protected readonly pending = computed(() => this.api.summary()?.pending ?? 0);
  /** Cuántas nuevas había cuando se cargó la lista: si suben, hay algo por traer. */
  private readonly pendingSeen = signal<number | null>(null);
  protected readonly hasNews = computed(() => {
    const seen = this.pendingSeen();
    return this.tab() === 'pending' && !this.only() && seen !== null && this.pending() > seen;
  });
  protected readonly badge = computed(() => {
    const count = this.pending();
    if (!count) return '';
    return count === 1 ? '1 nueva' : `${count} nuevas`;
  });
  protected readonly routeOptions = computed<SelectorOption[]>(() => [
    { value: 0, label: 'Todas las rutas' },
    ...(this.api.summary()?.routes ?? []).map((route) => ({
      value: route.id,
      label: route.pending ? `${route.title} (${route.pending} por responder)` : route.title,
    })),
  ]);
  protected readonly totalPages = computed(() => Math.ceil(this.total() / PAGE_SIZE));
  protected readonly emptyText = computed(() => {
    if (this.only()) return 'Esa pregunta ya no está.';
    return {
      pending: 'No hay preguntas nuevas.',
      answered: 'Todavía no hay preguntas respondidas.',
      hidden: 'No hay preguntas ocultas.',
      comments: 'Todavía no hay comentarios.',
    }[this.tab()];
  });

  private request?: Subscription;
  /** Pestaña, ruta y página de lo que está en pantalla. */
  private shown = '';

  constructor() {
    effect(() => {
      this.only();
      this.tab();
      this.routeFilter();
      this.page();
      untracked(() => this.load());
    });
  }

  protected selectTab(id: string): void {
    // La pestaña abierta también avisa el toque: no hay nada que cambiar ni que borrar.
    if (id === this.tab() && !this.only()) return;
    this.page.set(1);
    this.questions.set([]);
    this.comments.set([]);
    this.tab.set(id as InboxTab);
    if (this.only()) this.showAll();
  }

  protected filterRoute(value: string | number | null): void {
    this.page.set(1);
    this.routeFilter.set(Number(value) || null);
  }

  protected showAll(): void {
    this.questions.set([]);
    void this.router.navigate([], { relativeTo: this.route, queryParams: {}, replaceUrl: true });
  }

  protected load(): void {
    this.request?.unsubscribe();
    this.loading.set(true);
    this.loadError.set(null);
    this.refreshSummary();
    const id = this.only();
    const tab = this.tab();
    const filters = { route_id: this.routeFilter() ?? undefined, page: this.page(), limit: PAGE_SIZE };
    const view = JSON.stringify([id, tab, filters]);
    const fail = (error: unknown) => {
      // Lo de otra ruta u otra página no se puede quedar como si fuera lo pedido.
      if (view !== this.shown) {
        this.questions.set([]);
        this.comments.set([]);
      }
      this.loadError.set(parseApiError(error).userMessage);
    };
    if (id || tab !== 'comments') {
      this.request = this.api
        .questions(id ? { id } : { ...filters, status: tab })
        .pipe(finalize(() => this.loading.set(false)), takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: ({ data, total }) => {
            this.shown = view;
            this.questions.set(data);
            this.total.set(total);
          },
          error: fail,
        });
    } else {
      this.request = this.api
        .comments(filters)
        .pipe(finalize(() => this.loading.set(false)), takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: ({ data, total }) => {
            this.shown = view;
            this.comments.set(data);
            this.total.set(total);
          },
          error: fail,
        });
    }
  }

  /** La saca de esta pestaña si ya no es de aquí; abierta desde el aviso, se queda. */
  protected changed(item: LearningQuestionInboxItem): void {
    const before = this.questions().find((row) => row.id === item.id);
    if (this.only() || item.status === this.tab()) {
      this.questions.update((list) => list.map((row) => (row.id === item.id ? item : row)));
    } else {
      this.questions.update((list) => list.filter((row) => row.id !== item.id));
      this.total.update((total) => Math.max(0, total - 1));
      if (!this.questions().length && this.total()) {
        if (this.page() > 1) this.page.update((page) => page - 1);
        else this.load();
        return;
      }
    }
    // Las que llegaron mientras tanto siguen contando como nuevas por traer.
    const left = before?.status === 'pending' && item.status !== 'pending' ? 1 : 0;
    this.refreshSummary((_, seen) => (seen === null ? null : seen - left));
  }

  protected setCommentHidden(comment: LearningCommentAdminItem, hidden: boolean): void {
    if (this.changingComment()) return;
    this.changingComment.set(comment.id);
    this.api
      .setCommentHidden(comment.id, hidden)
      .pipe(
        finalize(() => this.changingComment.set(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (item) => {
          this.comments.update((list) => list.map((row) => (row.id === item.id ? item : row)));
          this.toast.success(hidden ? 'Comentario oculto' : 'Comentario visible otra vez');
        },
        error: (error) => this.toast.error(parseApiError(error).userMessage),
      });
  }

  private refreshSummary(
    seen: (pending: number, before: number | null) => number | null = (pending) => pending,
  ): void {
    this.api
      .loadSummary()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (summary) => this.pendingSeen.update((before) => seen(summary.pending, before)),
        // Sin contador la bandeja sigue sirviendo; el menú lo vuelve a pedir en un minuto.
        error: () => undefined,
      });
  }
}
