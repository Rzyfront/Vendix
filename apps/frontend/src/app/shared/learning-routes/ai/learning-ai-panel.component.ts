import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { ButtonComponent } from '../../components/button/button.component';
import { IconComponent } from '../../components/icon/icon.component';
import { INDUSTRY_METADATA } from '../../constants/industry-modules.constant';
import { LearningEditorContext } from '../learning-editor-ai';
import {
  LEARNING_LAYOUTS,
  LEARNING_LIMITS,
  LEARNING_ROLES,
  learningContentText,
  type LearningAiProposal,
  type LearningMediaJob,
} from '../learning-routes.contract';
import { useLearningAiSession, type AiTurn } from './learning-ai.session';

const START_IDEAS = [
  'Crea una ruta para meseros nuevos de un restaurante, de menos de 10 minutos, con un repaso al final',
  'Enseña a abrir y cerrar la caja a un cajero nuevo',
  'Convierte los videos de inventario en una ruta corta',
];
const CHANGE_IDEAS = ['Hazla más corta', 'Agrega un repaso', 'Cambia las imágenes'];
const SLIDE_IDEAS = ['Hazla más corta', 'Escribe mejor el guion', 'Cambia la imagen'];

const CHIP =
  'inline-flex min-h-9 items-center rounded-full border border-border bg-surface px-3 py-1 text-left text-xs font-semibold text-text-primary transition-colors hover:bg-text-secondary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50';
const SCOPE =
  'min-h-9 rounded-lg px-2 text-xs font-semibold text-text-primary transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50';

/** Una diapositiva de la propuesta, para leerla antes de aplicar. */
interface SlidePreview {
  key: string;
  position: number;
  title: string;
  video: boolean;
  image: boolean;
  layout: string;
  text: string;
  script: string;
}

interface PieceRow {
  key: string;
  position: number;
  title: string;
  jobs: LearningMediaJob[];
}

/**
 * QUI-1503 · Panel «Con IA» del editor de rutas: se pide un cambio, Vex prepara una
 * propuesta y la persona decide. Aplicar la deja como borrador; nada de aquí publica.
 */
@Component({
  selector: 'app-learning-ai-panel',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="flex h-full min-h-0 flex-col gap-3" aria-label="Diseñar con Vex" data-testid="learning-ai-panel">
      <div class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5" #scroller>
        @if (!session.turns().length) {
          <div class="vx-ai-surface flex flex-col gap-3 rounded-2xl p-3">
            <span class="vx-ai-badge vx-ai-badge--soft inline-flex items-center gap-1 self-start rounded-full px-2 py-0.5 text-[11px] font-semibold">
              <app-icon name="sparkles" [size]="12" /> Vex
            </span>
            <p class="text-sm text-text-primary">
              Cuéntame para quién es la ruta y qué debe aprender. Preparo las diapositivas, el guion y el examen con los
              videos que ya existen, y tú decides si se quedan.
            </p>
            <div class="flex flex-col items-start gap-2">
              @for (idea of startIdeas; track idea) {
                <button type="button" [class]="chip + ' rounded-xl'" [disabled]="locked()" (click)="send(idea)">{{ idea }}</button>
              }
            </div>
          </div>
        }

        <div class="flex flex-col gap-3" role="log" aria-label="Conversación con Vex">
          @for (turn of session.turns(); track turn.id) {
            @if (turn.role === 'user') {
              <p class="bubble max-w-[90%] self-end whitespace-pre-wrap break-words rounded-2xl rounded-br-md px-3 py-2 text-sm" data-testid="ai-said">{{ turn.text }}</p>
            } @else {
              <div class="flex flex-col gap-2 rounded-2xl rounded-bl-md border border-border bg-surface p-3">
                <p class="flex items-start gap-1.5 whitespace-pre-wrap break-words text-sm text-text-primary">
                  @if (turn.failed) {
                    <app-icon name="alert-triangle" [size]="14" class="mt-0.5 shrink-0 text-error" />
                  }
                  <span>{{ turn.text }}</span>
                </p>
                @if (turn.failed && $last && session.lastAsk() && !session.busy()) {
                  <app-button size="sm" variant="outline" data-testid="ai-retry" (clicked)="session.retryAsk()">
                    <app-icon slot="icon" name="refresh-cw" [size]="14" /> Intentar de nuevo
                  </app-button>
                }
                @if (turn.offer; as offer) {
                  @let proposal = offer.proposal;
                  <div class="flex flex-col gap-2 border-t border-border pt-2" data-testid="ai-proposal">
                    <p class="text-sm font-bold text-text-primary" data-testid="ai-summary">{{ summary(proposal, offer.slideKey) }}</p>
                    @if (turn.state === 'open') {
                      <ul class="flex flex-col gap-1 text-xs text-text-primary">
                        @if (!offer.slideKey) {
                          @for (change of headChanges(proposal); track change.label) {
                            <li class="break-words"><strong>{{ change.label }}:</strong> {{ change.text }}</li>
                          }
                          @if (removed(proposal); as titles) {
                            <li class="break-words" data-testid="ai-removed"><strong>Se quitan:</strong> {{ titles }}</li>
                          }
                          <li><strong>Para:</strong> {{ audience(proposal) }}</li>
                        }
                        @if (proposal.videos.length) {
                          <li><strong>Videos de la biblioteca:</strong> {{ videoTitles(proposal) }}</li>
                        }
                        @if (proposal.image_prompts.length) {
                          <li><strong>Imágenes por crear:</strong> {{ proposal.image_prompts.length }}</li>
                        }
                        @if (!offer.slideKey && proposal.draft.exam.enabled) {
                          <li><strong>Examen:</strong> {{ proposal.draft.exam.questions.length }} preguntas que puedes editar</li>
                        } @else if (!offer.slideKey && ctx.draft()?.exam?.enabled) {
                          <li data-testid="ai-exam-removed"><strong>Examen:</strong> se quita</li>
                        }
                      </ul>
                      <div class="flex flex-col gap-1.5">
                        @for (slide of preview(turn); track slide.key) {
                          <details class="rounded-xl border border-border px-2.5 py-2 text-xs text-text-primary" data-testid="ai-slide">
                            <summary class="cursor-pointer rounded font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                              {{ slide.position }}. {{ slide.title }}
                              <span class="font-normal">· {{ slide.video ? 'Video' : slide.layout }}</span>
                            </summary>
                            <div class="mt-2 flex flex-col gap-1.5">
                              @if (slide.text) {
                                <p class="whitespace-pre-wrap break-words"><strong>Se ve:</strong> {{ slide.text }}</p>
                              }
                              @if (slide.script) {
                                <p class="whitespace-pre-wrap break-words"><strong>Dice la voz:</strong> {{ slide.script }}</p>
                              }
                              @if (slide.image) {
                                <p>Con imagen nueva.</p>
                              }
                            </div>
                          </details>
                        }
                        @if (!offer.slideKey && proposal.draft.exam.enabled) {
                          <details class="rounded-xl border border-border px-2.5 py-2 text-xs text-text-primary" data-testid="ai-exam">
                            <summary class="cursor-pointer rounded font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                              Preguntas del examen
                            </summary>
                            <ol class="mt-2 flex list-decimal flex-col gap-2 pl-4">
                              @for (question of proposal.draft.exam.questions; track question.id) {
                                <li class="break-words">
                                  <p class="font-semibold">{{ question.question }}</p>
                                  <ul class="mt-1 flex flex-col gap-0.5">
                                    @for (option of question.options; track $index) {
                                      <li>
                                        {{ option }}
                                        @if ($index === question.correct) {
                                          <strong>· Correcta</strong>
                                        }
                                      </li>
                                    }
                                  </ul>
                                  @if (question.explanation) {
                                    <p class="mt-1">{{ question.explanation }}</p>
                                  }
                                </li>
                              }
                            </ol>
                          </details>
                        }
                      </div>
                      @if (session.stale()) {
                        <p class="flex items-start gap-1.5 text-xs text-text-primary" role="status" data-testid="ai-stale">
                          <app-icon name="alert-triangle" [size]="14" class="mt-px shrink-0 text-warning" />
                          Cambiaste {{ offer.slideKey ? 'esta diapositiva' : 'la ruta' }} después de pedirla. Al aplicar se
                          reemplaza lo que hiciste; puedes volver con «Deshacer».
                        </p>
                      }
                      <div class="flex flex-wrap gap-2">
                        <app-button size="sm" variant="ai" data-testid="ai-apply" [disabled]="locked()" (clicked)="session.apply()">
                          <app-icon slot="icon" name="check" [size]="14" /> Aplicar
                        </app-button>
                        <app-button size="sm" variant="outline" data-testid="ai-discard" [disabled]="locked()" (clicked)="session.discard()">
                          Descartar
                        </app-button>
                      </div>
                      <p class="text-xs text-text-primary">
                        Queda como borrador. Al aplicar se crean las voces y las imágenes de lo que cambió.
                      </p>
                    } @else {
                      <p class="text-xs font-semibold text-text-primary" data-testid="ai-state">{{ stateLabel(turn) }}</p>
                    }
                  </div>
                }
              </div>
            }
          }
          @if (session.busy()) {
            <p class="flex items-center gap-2 text-sm text-text-primary" role="status" data-testid="ai-busy">
              <span class="vx-ai-dot-pulse inline-block h-2 w-2 rounded-full" aria-hidden="true"></span>
              Vex está preparando la propuesta. Puede tardar un par de minutos.
            </p>
          }
        </div>

        @if (rows().length) {
          <section class="flex flex-col gap-2 rounded-2xl border border-border bg-surface p-3" aria-label="Voces e imágenes" data-testid="ai-media">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-xs font-bold text-text-primary" role="status">
                Voces e imágenes: {{ readyCount() }} de {{ session.pieces().length }} listas
              </h3>
              @if (!session.pending()) {
                <button type="button" [class]="chip" (click)="session.hidePieces()">Ocultar</button>
              }
            </div>
            <progress class="h-1.5 w-full" aria-label="Avance de voces e imágenes" [max]="session.pieces().length" [value]="readyCount()"></progress>
            <ul class="flex flex-col gap-2">
              @for (row of rows(); track row.key) {
                <li class="text-xs text-text-primary">
                  <p class="font-semibold">{{ row.position }}. {{ row.title }}</p>
                  @for (job of row.jobs; track job.kind) {
                    <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                      @switch (job.status) {
                        @case ('ready') { <app-icon name="check" [size]="14" class="text-success" /> }
                        @case ('failed') { <app-icon name="alert-triangle" [size]="14" class="text-error" /> }
                        @default { <span class="vx-ai-dot-pulse mx-[3px] inline-block h-2 w-2 rounded-full" aria-hidden="true"></span> }
                      }
                      <span class="min-w-0 flex-1">{{ pieceLabel(job) }}</span>
                      @if (job.status === 'failed') {
                        <button
                          type="button"
                          [class]="chip"
                          data-testid="ai-piece-retry"
                          [attr.aria-label]="'Reintentar ' + (job.kind === 'audio' ? 'la voz' : 'la imagen') + ' de ' + row.title"
                          [disabled]="session.working(job.slide_key, job.kind)"
                          (click)="session.retryFailed(job)"
                        >
                          Reintentar
                        </button>
                      } @else if (isOffered(job)) {
                        <button
                          type="button"
                          [class]="chip"
                          data-testid="ai-piece-use"
                          [attr.aria-label]="'Usar la imagen de Vex en ' + row.title"
                          (click)="session.useOffered(job.slide_key)"
                        >
                          Usar esta imagen
                        </button>
                      }
                    </div>
                  }
                </li>
              }
            </ul>
            @if (failedCount() > 1) {
              <app-button size="sm" variant="outline" (clicked)="session.retryFailed()">
                <app-icon slot="icon" name="refresh-cw" [size]="14" /> Reintentar las {{ failedCount() }} que fallaron
              </app-button>
            }
          </section>
        }

        @if (session.notice(); as notice) {
          <div class="flex flex-col items-start gap-2 rounded-2xl border border-border bg-surface p-3" role="alert" data-testid="ai-notice">
            <p class="flex items-start gap-1.5 text-sm text-text-primary">
              <app-icon name="alert-triangle" [size]="14" class="mt-0.5 shrink-0 text-error" /> {{ notice }}
            </p>
            @if (session.unsent().length) {
              <app-button size="sm" variant="outline" data-testid="ai-unsent" (clicked)="session.retryUnsent()">
                Guardar y crear voces e imágenes
              </app-button>
            }
          </div>
        }
      </div>

      <form class="flex shrink-0 flex-col gap-2 border-t border-border pt-3" (submit)="submit($event)">
        <div class="grid grid-cols-2 gap-1 rounded-xl border border-border p-1" role="group" aria-label="Qué se cambia">
          <button type="button" [class]="scope" [class.on]="!onlySlide()" [attr.aria-pressed]="!onlySlide()" (click)="slideScope.set(false)">
            Toda la ruta
          </button>
          <button
            type="button"
            data-testid="ai-scope-slide"
            [class]="scope"
            [class.on]="onlySlide()"
            [attr.aria-pressed]="onlySlide()"
            [disabled]="!selected()"
            (click)="slideScope.set(true)"
          >
            Diapositiva {{ selected()?.position ?? '' }}
          </button>
        </div>
        @if (session.turns().length || onlySlide()) {
          <div class="flex flex-wrap gap-1.5">
            @for (idea of onlySlide() ? slideIdeas : changeIdeas; track idea) {
              <button type="button" [class]="chip" data-testid="ai-chip" [disabled]="locked()" (click)="send(idea)">{{ idea }}</button>
            }
          </div>
        }
        <div class="flex items-end gap-2">
          <textarea
            rows="2"
            class="vx-field block min-w-0 flex-1 resize-none rounded-xl border border-border bg-surface px-3 py-2 text-sm text-text-primary placeholder:text-text-secondary focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
            aria-label="Qué quieres que haga Vex"
            data-testid="ai-input"
            [placeholder]="session.turns().length || onlySlide() ? 'Pide un cambio…' : 'Describe la ruta…'"
            [attr.maxlength]="limit"
            [value]="text()"
            (input)="text.set($any($event.target).value)"
            (keydown.enter)="onEnter($event)"
          ></textarea>
          <app-button type="submit" size="sm" variant="ai" ariaLabel="Enviar a Vex" data-testid="ai-send" [disabled]="locked() || !text().trim()">
            <app-icon slot="icon" name="arrow-up" [size]="16" />
          </app-button>
        </div>
      </form>
    </section>
  `,
  styles: `
    :host { display: block; height: 100%; min-height: 0; }
    .bubble { background: color-mix(in srgb, var(--color-secondary) 60%, black); color: white; }
    .on { background: color-mix(in srgb, var(--color-primary) 12%, transparent); color: var(--color-primary-on-tint); }
    progress { accent-color: var(--color-primary); }
  `,
})
export class LearningAiPanelComponent {
  protected readonly ctx = inject(LearningEditorContext);
  protected readonly session = useLearningAiSession();

  protected readonly startIdeas = START_IDEAS;
  protected readonly changeIdeas = CHANGE_IDEAS;
  protected readonly slideIdeas = SLIDE_IDEAS;
  protected readonly chip = CHIP;
  protected readonly scope = SCOPE;
  protected readonly limit = LEARNING_LIMITS.ai_instruction;

  protected readonly text = signal('');
  protected readonly slideScope = signal(false);
  private readonly scroller = viewChild.required<ElementRef<HTMLElement>>('scroller');

  protected readonly selected = computed(() => {
    const slides = this.ctx.draft()?.slides ?? [];
    const index = slides.findIndex((slide) => slide.key === this.ctx.selectedKey());
    return index < 0 ? null : { key: slides[index].key, position: index + 1 };
  });
  /** Sin diapositiva elegida, el pedido es para toda la ruta. */
  protected readonly onlySlide = computed(() => this.slideScope() && !!this.selected());
  protected readonly locked = computed(() => this.session.busy() || !this.ctx.draft());

  protected readonly rows = computed<PieceRow[]>(() => {
    const pieces = this.session.pieces();
    return (this.ctx.draft()?.slides ?? [])
      .map((slide, index) => ({
        key: slide.key,
        position: index + 1,
        title: slide.title || 'Sin nombre',
        jobs: pieces.filter((job) => job.slide_key === slide.key).sort((a, b) => a.kind.localeCompare(b.kind)),
      }))
      .filter((row) => row.jobs.length);
  });
  protected readonly readyCount = computed(() => this.count('ready'));
  protected readonly failedCount = computed(() => this.count('failed'));

  constructor() {
    // Lo último que se dijo queda a la vista.
    effect((onCleanup) => {
      this.session.turns();
      this.session.busy();
      const frame = requestAnimationFrame(() => {
        const element = this.scroller().nativeElement;
        element.scrollTop = element.scrollHeight;
      });
      onCleanup(() => cancelAnimationFrame(frame));
    });
  }

  protected send(text: string): void {
    this.session.ask(text, this.onlySlide() ? (this.selected()?.key ?? null) : null);
  }

  protected submit(event: Event): void {
    event.preventDefault();
    if (this.locked() || !this.text().trim()) return;
    this.send(this.text());
    this.text.set('');
  }

  protected onEnter(event: Event): void {
    const { shiftKey, isComposing } = event as KeyboardEvent;
    if (!shiftKey && !isComposing) this.submit(event);
  }

  protected summary({ draft, changed_slides, duration_seconds }: LearningAiProposal, slideKey: string | null): string {
    if (slideKey) {
      const index = draft.slides.findIndex((slide) => slide.key === slideKey);
      return `Cambios en la diapositiva ${index + 1}`;
    }
    const total = draft.slides.length;
    const slides = `${total} ${total === 1 ? 'diapositiva' : 'diapositivas'}`;
    const minutes = `${Math.max(1, Math.round(duration_seconds / 60))} min`;
    return changed_slides.length === total
      ? `Preparé ${slides} · ${minutes}`
      : `La ruta queda con ${slides} · ${minutes}. ${changed_slides.length} con cambios`;
  }

  protected audience({ draft }: LearningAiProposal): string {
    const industries = draft.industries.map((key) => INDUSTRY_METADATA[key].label);
    const roles = draft.roles.map((key) => LEARNING_ROLES.find((role) => role.key === key)?.label ?? key);
    return `${industries.join(', ') || 'todas las industrias'} · ${roles.join(', ') || 'todos los roles'}`;
  }

  /** Lo que la ruta tiene hoy y la propuesta no trae: al aplicar desaparece. */
  protected removed({ draft }: LearningAiProposal): string {
    const kept = new Set(draft.slides.map((slide) => slide.key));
    return (this.ctx.draft()?.slides ?? [])
      .filter((slide) => !kept.has(slide.key))
      .map((slide) => slide.title || 'Sin nombre')
      .join(', ');
  }

  protected headChanges({ draft }: LearningAiProposal): { label: string; text: string }[] {
    const now = this.ctx.draft();
    return [
      { label: 'Título', text: draft.title, before: now?.title },
      { label: 'Resumen', text: draft.summary, before: now?.summary },
    ].filter(({ text, before }) => text && text !== before);
  }

  protected isOffered(job: LearningMediaJob): boolean {
    return job.kind === 'image' && !!this.session.offered(job.slide_key);
  }

  protected videoTitles({ videos }: LearningAiProposal): string {
    return videos.map((video) => video.title).join(', ');
  }

  protected preview({ offer }: AiTurn): SlidePreview[] {
    if (!offer) return [];
    const { draft, changed_slides, image_prompts } = offer.proposal;
    return draft.slides.flatMap((slide, index) =>
      changed_slides.includes(slide.key)
        ? [
            {
              key: slide.key,
              position: index + 1,
              title: slide.title,
              video: slide.kind === 'video',
              image: image_prompts.some((image) => image.slide_key === slide.key),
              layout: LEARNING_LAYOUTS.find((layout) => layout.key === slide.layout)?.label ?? '',
              text: learningContentText(slide.content),
              script: slide.script,
            },
          ]
        : [],
    );
  }

  protected stateLabel({ state }: AiTurn): string {
    if (state === 'applied') return 'Aplicada. Sigue como borrador: revísala antes de publicar.';
    return state === 'discarded' ? 'Descartada.' : 'Reemplazada por la siguiente.';
  }

  protected pieceLabel(job: LearningMediaJob): string {
    const name = job.kind === 'audio' ? 'Voz' : 'Imagen';
    if (job.status === 'failed') return `${name}: ${job.error ?? 'no se pudo crear.'}`;
    if (this.isOffered(job)) return `${name}: lista, sin poner en la diapositiva`;
    return `${name}: ${job.status === 'ready' ? 'lista' : 'creando…'}`;
  }

  private count(status: LearningMediaJob['status']): number {
    return this.session.pieces().filter((job) => job.status === status).length;
  }
}
