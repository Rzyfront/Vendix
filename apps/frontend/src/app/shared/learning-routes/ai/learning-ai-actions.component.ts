import { ChangeDetectionStrategy, Component, computed, inject, linkedSignal, signal } from '@angular/core';
import { ButtonComponent } from '../../components/button/button.component';
import { IconComponent } from '../../components/icon/icon.component';
import { LearningEditorContext } from '../learning-editor-ai';
import { LEARNING_LIMITS, learningScriptText } from '../learning-routes.contract';
import { useLearningAiSession, type LearningAiSession, type MediaKind } from './learning-ai.session';

/** Lo que comparten los dos botones: la diapositiva elegida y cómo va su pieza. */
function useSlidePiece(kind: MediaKind) {
  const ctx = inject(LearningEditorContext);
  const session: LearningAiSession = useLearningAiSession();
  const slide = computed(() => ctx.draft()?.slides.find((item) => item.key === ctx.selectedKey()) ?? null);
  const job = computed(() => {
    const current = slide();
    return current && session.job(current.key, kind);
  });
  const working = computed(() => {
    const current = slide();
    return !!current && session.working(current.key, kind);
  });
  /** Lo que no dejó crearla: su propio fallo, o que la ruta no se pudo guardar. */
  const problem = computed(() => {
    const current = slide();
    if (!current || working()) return '';
    if (session.unsent().some((item) => item.slide_key === current.key && item.kind === kind)) return session.notice();
    const last = job();
    return last?.status === 'failed' ? (last.error ?? 'No se pudo crear. Vuelve a intentarlo.') : '';
  });
  return { session, slide, job, working, problem };
}

/** «Generar audio» de la diapositiva elegida. Con el mismo guion no se vuelve a pagar. */
@Component({
  selector: 'app-learning-voice-actions',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (piece.slide()) {
      <div class="flex min-w-0 flex-col items-start gap-1">
        <app-button
          size="sm"
          variant="ai"
          data-testid="voice-generate"
          [loading]="piece.working()"
          [showTextWhileLoading]="true"
          [disabled]="!hasScript()"
          (clicked)="generate()"
        >
          <app-icon slot="icon" name="volume-2" [size]="14" />
          {{ piece.working() ? 'Creando la voz…' : piece.job() ? 'Volver a generar' : 'Generar audio' }}
        </app-button>
        @if (!hasScript()) {
          <span class="text-xs text-text-primary">Escribe primero lo que dice la voz.</span>
        }
        @if (upToDate()) {
          <span class="text-xs text-text-primary" role="status" data-testid="voice-ready">La voz ya está al día con este guion.</span>
        }
        @if (piece.problem(); as problem) {
          <span class="text-xs text-text-primary" role="alert" data-testid="voice-problem">{{ problem }}</span>
        }
      </div>
    }
  `,
})
export class LearningVoiceActionsComponent {
  protected readonly piece = useSlidePiece('audio');
  protected readonly hasScript = computed(() => !!learningScriptText(this.piece.slide()?.script ?? ''));

  /** Guion que ya tenía su voz al pedirla: sin decirlo, tocar el botón parece no hacer nada. */
  private readonly ready = signal<{ key: string; script: string } | null>(null);
  protected readonly upToDate = computed(() => {
    const slide = this.piece.slide();
    const ready = this.ready();
    return !!slide && !this.piece.working() && slide.key === ready?.key && slide.script === ready.script;
  });

  protected async generate(): Promise<void> {
    const slide = this.piece.slide();
    if (!slide || this.piece.working()) return;
    const { key, script } = slide;
    const { session } = this.piece;
    this.ready.set(null);
    await session.create([{ kind: 'audio', slide_key: key }]);
    const unsent = session.unsent().some((item) => item.slide_key === key && item.kind === 'audio');
    if (!unsent && session.job(key, 'audio')?.status === 'ready') this.ready.set({ key, script });
  }
}

/** Crea la imagen principal de la diapositiva elegida a partir de una frase. */
@Component({
  selector: 'app-learning-image-actions',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (piece.slide(); as slide) {
      @if (piece.working()) {
        <p class="flex items-center gap-2 text-xs text-text-primary" role="status" data-testid="image-working">
          <span class="vx-ai-dot-pulse inline-block h-2 w-2 rounded-full" aria-hidden="true"></span>
          Creando la imagen… Puedes seguir trabajando.
        </p>
      } @else if (writing()) {
        <div class="flex flex-col gap-2">
          <label class="block text-xs font-semibold text-text-primary">
            Qué se debe ver
            <textarea
              rows="3"
              class="vx-field mt-1 block w-full rounded-xl border border-border bg-surface px-3 py-2 text-sm font-normal text-text-primary placeholder:text-text-secondary focus:border-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
              placeholder="Ej.: Una mesera toma un pedido en un restaurante lleno"
              data-testid="image-prompt"
              [attr.maxlength]="limit"
              [value]="prompt()"
              (input)="prompt.set($any($event.target).value)"
            ></textarea>
          </label>
          @if (slide.layout === 'text_only') {
            <p class="text-xs text-text-primary">Esta diapositiva usa el diseño «Solo texto»: escoge otro para que la imagen se vea.</p>
          }
          <div class="flex flex-wrap gap-2">
            <app-button size="sm" variant="ai" data-testid="image-create" [disabled]="!prompt().trim()" (clicked)="create()">
              <app-icon slot="icon" name="sparkles" [size]="14" /> Crear imagen
            </app-button>
            <app-button size="sm" variant="ghost" (clicked)="writingFor.set(null)">Cancelar</app-button>
          </div>
        </div>
      } @else {
        <app-button size="sm" variant="outline" data-testid="image-open" (clicked)="writingFor.set(slide.key)">
          <app-icon slot="icon" name="sparkles" [size]="14" />
          {{ slide.image_key ? 'Crear otra con IA' : 'Crear imagen con IA' }}
        </app-button>
      }
      @if (offered(); as offer) {
        <div class="mt-2 flex flex-col items-start gap-2 rounded-xl border border-border p-2" data-testid="image-offer">
          <p class="text-xs text-text-primary" role="status">Vex creó esta imagen y no está puesta en la diapositiva.</p>
          @if (offer.image?.url; as url) {
            <img class="max-h-32 w-full rounded-lg object-cover" alt="Imagen que creó Vex" [src]="url" />
          }
          <app-button size="sm" variant="outline" data-testid="image-use" (clicked)="piece.session.useOffered(slide.key)">
            <app-icon slot="icon" name="check" [size]="14" /> Usar esta imagen
          </app-button>
        </div>
      }
      @if (piece.problem(); as problem) {
        <p class="mt-1 text-xs text-text-primary" role="alert" data-testid="image-problem">{{ problem }}</p>
      }
    }
  `,
})
export class LearningImageActionsComponent {
  protected readonly piece = useSlidePiece('image');
  protected readonly limit = LEARNING_LIMITS.image_prompt;
  /** Diapositiva que se está describiendo: al cambiar de diapositiva se cierra. */
  protected readonly writingFor = signal<string | null>(null);
  protected readonly writing = computed(() => this.writingFor() === this.piece.slide()?.key);
  protected readonly offered = computed(() => {
    const slide = this.piece.slide();
    return slide && this.piece.session.offered(slide.key);
  });
  /** Empieza con lo último que se pidió para esa diapositiva. */
  protected readonly prompt = linkedSignal({
    source: this.writingFor,
    computation: () => this.piece.job()?.prompt ?? this.piece.slide()?.image_alt ?? '',
  });

  protected create(): void {
    const slide = this.piece.slide();
    const prompt = this.prompt().trim();
    if (!slide || !prompt) return;
    this.writingFor.set(null);
    void this.piece.session.create([{ kind: 'image', slide_key: slide.key, prompt }]);
  }
}
