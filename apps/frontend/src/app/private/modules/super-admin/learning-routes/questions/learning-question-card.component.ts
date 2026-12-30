import {
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import { AlertBannerComponent } from '../../../../../shared/components/alert-banner/alert-banner.component';
import { BadgeComponent } from '../../../../../shared/components/badge/badge.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { LearningCommunityAdminService } from '../../../../../shared/learning-routes/community/learning-community-admin.service';
import {
  LEARNING_LIMITS,
  LEARNING_ROLES,
  LearningIndustry,
  LearningQuestionInboxItem,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import { PanelDatePipe } from '../../../../../shared/pipes/panel-date.pipe';

const INDUSTRY_LABELS: Record<LearningIndustry, string> = {
  retail: 'Comercio',
  restaurant: 'Restaurante',
  manufacturing: 'Manufactura',
  service: 'Servicios',
  gym: 'Gimnasio',
  construction: 'Construcción',
  hospitality: 'Hotelería',
  administration: 'Administración',
};
const ROLE_LABELS = new Map<string, string>(LEARNING_ROLES.map((role) => [role.key, role.label]));

/** Respuesta sin enviar de una pregunta que ya no está en pantalla. */
export interface AnswerInProgress {
  text: string;
  editing: boolean;
  suggested: boolean;
}

/** Una pregunta de la bandeja: quién la hizo, la respuesta y lo que se puede hacer con ella. */
@Component({
  selector: 'app-learning-question-card',
  standalone: true,
  imports: [AlertBannerComponent, BadgeComponent, ButtonComponent, IconComponent, PanelDatePipe],
  templateUrl: './learning-question-card.component.html',
  host: { class: 'block' },
})
export class LearningQuestionCardComponent implements OnInit {
  private readonly api = inject(LearningCommunityAdminService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly item = input.required<LearningQuestionInboxItem>();
  readonly highlighted = input(false);
  /** De la bandeja: cambiar de pestaña, de ruta o de página no borra lo escrito. */
  readonly drafts = input<Map<string, AnswerInProgress>>(new Map());
  /** Como quedó después de responderla, corregirla, ocultarla o mostrarla. */
  readonly changed = output<LearningQuestionInboxItem>();

  protected readonly max = LEARNING_LIMITS.answer;
  protected readonly text = signal('');
  protected readonly editing = signal(false);
  protected readonly suggested = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal<'answer' | 'draft' | 'hide' | null>(null);

  protected readonly fieldId = computed(() => `learning-answer-${this.item().id}`);
  protected readonly writing = computed(
    () => this.item().status !== 'hidden' && (!this.item().answer || this.editing()),
  );
  protected readonly where = computed(() => {
    const { route_title, slide_title } = this.item();
    return slide_title ? `${route_title} · ${slide_title}` : route_title;
  });
  protected readonly profile = computed(() => {
    const { industries, roles } = this.item();
    return [
      industries.map((key) => INDUSTRY_LABELS[key] ?? key).join(', ') || 'Sin industria',
      roles.map((key) => ROLE_LABELS.get(key) ?? key).join(', ') || 'Sin rol',
    ].join(' · ');
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      if (this.text().trim())
        this.drafts().set(this.item().id, {
          text: this.text(),
          editing: this.editing(),
          suggested: this.suggested(),
        });
      else this.drafts().delete(this.item().id);
    });
  }

  ngOnInit(): void {
    const { id, status } = this.item();
    const draft = this.drafts().get(id);
    // Si mientras tanto otra persona la respondió, lo escrito para una nueva ya no aplica.
    if (!draft || status !== (draft.editing ? 'answered' : 'pending')) return;
    this.text.set(draft.text);
    this.editing.set(draft.editing);
    this.suggested.set(draft.suggested);
  }

  protected write(event: Event): void {
    this.text.set((event.target as HTMLTextAreaElement).value);
    this.error.set(null);
  }

  protected edit(): void {
    this.text.set(this.item().answer ?? '');
    this.suggested.set(false);
    this.error.set(null);
    this.editing.set(true);
  }

  protected cancelEdit(): void {
    this.editing.set(false);
    this.text.set('');
    this.suggested.set(false);
    this.error.set(null);
  }

  protected send(): void {
    const answer = this.text().trim();
    if (!answer || this.busy()) return;
    const edit = this.editing();
    this.start('answer');
    this.api
      .answer(this.item().id, answer, edit)
      .pipe(
        finalize(() => this.busy.set(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (item) => {
          this.cancelEdit();
          this.toast.success(edit ? 'Respuesta corregida' : 'Respuesta publicada en la ruta');
          this.changed.emit(item);
        },
        error: (error) => this.error.set(parseApiError(error).userMessage),
      });
  }

  /** Llena la caja; enviarla sigue siendo decisión de una persona. */
  protected async suggest(): Promise<void> {
    if (this.busy()) return;
    if (this.text().trim()) {
      const replace = await this.dialog.confirm({
        title: 'Reemplazar lo que escribiste',
        message: 'La sugerencia de la IA va a reemplazar el texto de la respuesta.',
        confirmText: 'Reemplazar',
        cancelText: 'Cancelar',
      });
      if (!replace || this.busy()) return;
    }
    this.start('draft');
    this.api
      .draft(this.item().id)
      .pipe(
        finalize(() => this.busy.set(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: ({ answer }) => {
          this.text.set(answer);
          this.suggested.set(true);
        },
        error: (error) => this.error.set(parseApiError(error).userMessage),
      });
  }

  protected async setHidden(hidden: boolean): Promise<void> {
    if (this.busy()) return;
    if (hidden && this.text().trim()) {
      const discard = await this.dialog.confirm({
        title: 'Ocultar sin responder',
        message: 'Vas a perder la respuesta que estás escribiendo.',
        confirmText: 'Ocultar',
        cancelText: 'Cancelar',
      });
      if (!discard || this.busy()) return;
    }
    this.start('hide');
    this.api
      .setQuestionHidden(this.item().id, hidden)
      .pipe(
        finalize(() => this.busy.set(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (item) => {
          this.text.set('');
          this.toast.success(
            hidden
              ? 'Pregunta oculta'
              : item.status === 'pending'
                ? 'La pregunta volvió a «Nuevas»'
                : 'Pregunta visible otra vez',
          );
          this.changed.emit(item);
        },
        error: (error) => this.error.set(parseApiError(error).userMessage),
      });
  }

  private start(action: 'answer' | 'draft' | 'hide'): void {
    this.busy.set(action);
    this.error.set(null);
  }
}
