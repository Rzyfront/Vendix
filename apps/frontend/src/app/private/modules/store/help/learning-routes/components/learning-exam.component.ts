import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import type {
  LearningExamAnswer,
  LearningExamReply,
  LearningExamResult,
  LearningExamView,
} from '../../../../../../shared/learning-routes/learning-routes.contract';
import { LearningRoutesService } from '../../../../../../shared/learning-routes/learning-routes.service';
import { isSubscriptionRefusal } from '../state/progress-saver';

/**
 * El repaso opcional: una pregunta por pantalla y la respuesta al instante. No toca
 * el avance de la ruta; cerrarlo a medias no guarda nada.
 */
@Component({
  selector: 'app-learning-exam',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (result(); as score) {
      <div class="lx-result" role="status">
        <span class="lx-score">{{ score.correct }} de {{ score.total }}</span>
        <h2 #heading tabindex="-1">{{ resultTitle(score) }}</h2>
        <p>Es solo un repaso: tu ruta ya quedó terminada.</p>
        <div class="lx-actions">
          <button type="button" class="lv-btn" (click)="repeat()">
            <app-icon name="rotate-ccw" [size]="16" /> Repetir
          </button>
          <button type="button" class="lv-btn lv-btn-main" (click)="closed.emit(score)">Listo</button>
        </div>
      </div>
    } @else if (question(); as item) {
      <p class="lx-step">Pregunta {{ index() + 1 }} de {{ exam().questions.length }}</p>
      <h2 #heading tabindex="-1">{{ item.question }}</h2>
      <div class="lx-options" role="group" aria-label="Respuestas">
        @for (option of item.options; track $index) {
          <button
            type="button"
            class="lx-option"
            [class.lx-right]="reply()?.correct_option === $index"
            [class.lx-wrong]="reply() && chosen() === $index && !reply()!.is_correct"
            [attr.aria-pressed]="chosen() === $index"
            [disabled]="sending() || !!reply()"
            (click)="answer($index)"
          >
            <span>{{ option }}</span>
            @if (reply()?.correct_option === $index) {
              <app-icon name="check" [size]="18" />
              <span class="sr-only">Respuesta correcta</span>
            } @else if (reply() && chosen() === $index) {
              <app-icon name="x" [size]="18" />
              <span class="sr-only">Tu respuesta</span>
            }
          </button>
        }
      </div>
      <div aria-live="polite">
        @if (reply(); as graded) {
          <div class="lx-explain" [class.lx-explain-right]="graded.is_correct">
            <strong>{{ graded.is_correct ? '¡Correcto!' : 'Casi. Esta es la explicación:' }}</strong>
            <p>{{ graded.explanation }}</p>
          </div>
        } @else if (failed(); as message) {
          <p class="lx-error">{{ message }}</p>
        }
      </div>
      <div class="lx-actions">
        <button type="button" class="lv-btn" (click)="closed.emit(finalResult())">Salir del repaso</button>
        @if (reply()) {
          <button type="button" class="lv-btn lv-btn-main" (click)="advance()">
            {{ finalResult() ? 'Ver resultado' : 'Siguiente pregunta' }}
          </button>
        }
      </div>
    }
  `,
  styleUrls: ['./viewer-buttons.scss', './learning-exam.component.scss'],
})
export class LearningExamComponent {
  private readonly routes = inject(LearningRoutesService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly heading = viewChild<ElementRef<HTMLElement>>('heading');

  readonly routeId = input.required<number>();
  readonly version = input.required<number>();
  readonly exam = input.required<LearningExamView>();
  /** Con el resultado si contestó todo; `null` si salió antes. */
  readonly closed = output<LearningExamResult | null>();
  /** Apenas se contesta todo: ya quedó guardado, aunque después se repita y se salga. */
  readonly graded = output<LearningExamResult>();

  protected readonly index = linkedSignal({ source: this.exam, computation: () => 0 });
  protected readonly question = computed(() => this.exam().questions[this.index()] ?? null);
  protected readonly chosen = signal<number | null>(null);
  protected readonly reply = signal<LearningExamReply['answers'][number] | null>(null);
  protected readonly sending = signal(false);
  protected readonly failed = signal<string | null>(null);
  /** Llega con la última respuesta; se muestra después de leer la explicación. */
  protected readonly finalResult = signal<LearningExamResult | null>(null);
  protected readonly result = signal<LearningExamResult | null>(null);
  private answers: LearningExamAnswer[] = [];

  constructor() {
    this.focusHeading();
  }

  protected answer(option: number): void {
    const question = this.question();
    if (!question || this.sending() || this.reply()) return;
    this.chosen.set(option);
    this.sending.set(true);
    this.failed.set(null);
    const answers = [...this.answers, { question_id: question.id, option }];
    this.routes
      .answerExam(this.routeId(), { version: this.version(), answers })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (graded) => {
          this.answers = answers;
          this.sending.set(false);
          this.reply.set(graded.answers.find((item) => item.question_id === question.id) ?? null);
          this.finalResult.set(graded.result);
          if (graded.result) this.graded.emit(graded.result);
        },
        error: (error: unknown) => {
          this.sending.set(false);
          this.chosen.set(null);
          this.failed.set(failureMessage(error));
        },
      });
  }

  protected advance(): void {
    const result = this.finalResult();
    if (result) this.result.set(result);
    else {
      this.index.update((index) => index + 1);
      this.clearQuestion();
    }
    this.focusHeading();
  }

  protected repeat(): void {
    this.answers = [];
    this.finalResult.set(null);
    this.result.set(null);
    this.index.set(0);
    this.clearQuestion();
    this.focusHeading();
  }

  protected resultTitle(score: LearningExamResult): string {
    if (score.correct === score.total) return '¡Las acertaste todas!';
    return score.correct * 2 >= score.total ? '¡Vas muy bien!' : 'Repásala cuando quieras';
  }

  private clearQuestion(): void {
    this.chosen.set(null);
    this.reply.set(null);
    this.failed.set(null);
  }

  private focusHeading(): void {
    afterNextRender(() => this.heading()?.nativeElement.focus(), { injector: this.injector });
  }
}

/** Solo invita a tocar otra vez cuando repetir puede servir. */
function failureMessage(error: unknown): string {
  if (error instanceof HttpErrorResponse && error.status === 404)
    return 'Esta ruta ya no está disponible, así que no podemos revisar el repaso.';
  if (isSubscriptionRefusal(error))
    return 'No podemos revisar el repaso: la suscripción de la tienda no está activa.';
  return 'No pudimos revisar tu respuesta. Tócala otra vez.';
}
