import { ChangeDetectionStrategy, Component, computed, effect, inject, input, linkedSignal, signal } from '@angular/core';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import {
  learningContentText,
  learningReadingSeconds,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import { slideAudio } from '../state/learning-route-doc';
import { LearningRouteEditorStore } from '../state/learning-route-editor.store';
import { LearningSlideCanvasComponent } from './learning-slide-canvas.component';

/**
 * El borrador como se verá al publicarlo, en computador o en celular. Usa las voces
 * guardadas y se salta las desactualizadas, igual que al publicar. No guarda avance.
 */
@Component({
  selector: 'app-learning-route-preview',
  standalone: true,
  imports: [ButtonComponent, IconComponent, LearningSlideCanvasComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(keydown.arrowRight)': 'step($event, 1)', '(keydown.arrowLeft)': 'step($event, -1)' },
  template: `
    <div class="flex flex-col items-center gap-3" data-testid="route-preview">
      <div class="flex w-full flex-wrap items-center justify-between gap-2">
        <div class="flex rounded-xl border border-border p-0.5" role="group" aria-label="Tamaño de pantalla">
          <app-button size="sm" [variant]="device() === 'desktop' ? 'primary' : 'ghost'" [ariaPressed]="device() === 'desktop'" data-testid="preview-desktop" (clicked)="device.set('desktop')">
            <app-icon slot="icon" name="monitor" [size]="14" /> Computador
          </app-button>
          <app-button size="sm" [variant]="device() === 'mobile' ? 'primary' : 'ghost'" [ariaPressed]="device() === 'mobile'" data-testid="preview-mobile" (clicked)="device.set('mobile')">
            <app-icon slot="icon" name="smartphone" [size]="14" /> Celular
          </app-button>
        </div>
        <app-button size="sm" variant="outline" [ariaPressed]="subtitles()" (clicked)="subtitles.set(!subtitles())">
          <app-icon slot="icon" name="message-square" [size]="14" /> Subtítulos
        </app-button>
      </div>

      @if (slide(); as current) {
        <div class="flex w-full gap-1" aria-hidden="true">
          @for (item of store.slides(); track item.key; let position = $index) {
            <span class="h-1 flex-1 rounded-full" [class.bg-primary]="position <= index()" [class.bg-border]="position > index()"></span>
          }
        </div>
        <div class="w-full" [class.max-w-5xl]="device() === 'desktop'" [class.max-w-sm]="device() === 'mobile'">
          @for (item of [current]; track item.key) {
            <app-learning-slide-canvas
              mode="play"
              [slide]="item"
              [media]="store.media()"
              [device]="device()"
              [autoplay]="playing() && (!voice() || voiceDone())"
              (next)="go(1)"
              (videoEnded)="finished()"
            />
          }
          @if (subtitles() && current.script.trim()) {
            <p class="mt-2 rounded-xl border border-border bg-surface px-3 py-2 text-center text-sm text-text-primary" data-testid="preview-subtitles">{{ current.script }}</p>
          }
        </div>
        @if (playing() && !voiceDone() && voice(); as url) {
          <audio class="hidden" autoplay [src]="url" (ended)="onVoiceEnd()" (error)="onVoiceEnd()"></audio>
        }
        <div class="flex items-center gap-2">
          <app-button variant="outline" [disabled]="index() === 0" (clicked)="go(-1)">
            <app-icon slot="icon" name="chevron-left" [size]="16" /> Anterior
          </app-button>
          <app-button variant="outline" [ariaPressed]="playing()" data-testid="preview-play" (clicked)="playing.set(!playing())">
            <app-icon slot="icon" [name]="playing() ? 'pause' : 'play'" [size]="16" /> {{ playing() ? 'Pausar' : 'Reproducir' }}
          </app-button>
          <app-button variant="outline" data-testid="preview-next" [disabled]="last()" (clicked)="go(1)">
            Siguiente <app-icon name="chevron-right" [size]="16" />
          </app-button>
        </div>
        <p class="text-xs text-text-primary" role="status">
          Diapositiva {{ index() + 1 }} de {{ store.slides().length }}{{ last() && store.doc()?.exam?.enabled ? '. Después sale el examen opcional.' : '' }}
        </p>
      } @else {
        <p class="py-16 text-sm text-text-primary">Agrega una diapositiva para ver la ruta.</p>
      }
    </div>
  `,
})
export class LearningRoutePreviewComponent {
  protected readonly store = inject(LearningRouteEditorStore);
  /** Solo reproduce mientras se ve: el editor la deja montada. */
  readonly active = input(true);

  protected readonly device = signal<'desktop' | 'mobile'>('desktop');
  protected readonly subtitles = signal(true);
  protected readonly playing = signal(false);
  protected readonly slide = this.store.slide;
  protected readonly index = this.store.selectedIndex;
  protected readonly last = computed(() => this.index() >= this.store.slides().length - 1);
  protected readonly voice = computed(() => {
    const slide = this.slide();
    const audio = slide && slideAudio(slide, this.store.media().audio);
    return audio?.state === 'current' ? audio.url : null;
  });

  /** Primero la voz y después el video, como cuenta la duración de la ruta. */
  protected readonly voiceDone = linkedSignal({ source: this.store.selectedKey, computation: () => false });

  constructor() {
    effect(() => {
      if (!this.active()) this.playing.set(false);
    });
    // Sin voz ni video, la diapositiva dura lo que toma leerla.
    effect((onCleanup) => {
      const slide = this.slide();
      if (!this.playing() || !slide || this.voice() || slide.kind === 'video') return;
      const seconds = learningReadingSeconds(slide.script || learningContentText(slide.content));
      const timer = setTimeout(() => this.finished(), seconds * 1000);
      onCleanup(() => clearTimeout(timer));
    });
  }

  protected onVoiceEnd(): void {
    this.voiceDone.set(true);
    if (this.slide()?.kind !== 'video') this.finished();
  }

  protected finished(): void {
    if (!this.playing() || this.slide()?.advance !== 'auto') return;
    if (this.last()) this.playing.set(false);
    else this.go(1);
  }

  protected step(event: Event, step: 1 | -1): void {
    if ((event.target as HTMLElement).closest('video, input')) return;
    event.preventDefault();
    this.go(step);
  }

  protected go(step: 1 | -1): void {
    const target = this.store.slides()[this.index() + step];
    if (target) this.store.select(target.key);
  }
}
