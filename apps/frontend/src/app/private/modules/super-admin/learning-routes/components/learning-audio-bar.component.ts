import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, input, signal, viewChild } from '@angular/core';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import { NO_AUDIO, clockLabel, type SlideAudio } from '../state/learning-route-doc';

/** La misma voz se puede oír desde el lienzo y desde el panel «Voz»: suena una a la vez. */
let sounding: HTMLAudioElement | null = null;

export function stopLearningAudio(): void {
  sounding?.pause();
  sounding = null;
}

/** Reproductor de la voz guardada. Solo reproduce: nunca la genera. */
@Component({
  selector: 'app-learning-audio-bar',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let voice = audio() ?? none;
    <div class="flex flex-wrap items-center gap-3 rounded-2xl border border-border bg-surface px-3 py-2" data-testid="audio-bar">
      @if (voice.url; as url) {
        <audio
          #player
          class="hidden"
          preload="none"
          [src]="url"
          (play)="onPlay(player)"
          (pause)="playing.set(false)"
          (ended)="playing.set(false)"
          (timeupdate)="time.set(player.currentTime)"
          (error)="failed.set(true)"
        ></audio>
        <button
          type="button"
          class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-primary/25 bg-primary/10 text-primary-on-tint transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          [attr.aria-label]="playing() ? 'Pausar la voz' : 'Oír la voz'"
          data-testid="audio-play"
          (click)="toggle()"
        >
          <app-icon [name]="playing() ? 'pause' : 'play'" [size]="16" />
        </button>
        <input
          type="range"
          class="track min-w-24 flex-1"
          min="0"
          step="0.1"
          aria-label="Avance de la voz"
          [max]="voice.seconds ?? 0"
          [value]="time()"
          [attr.aria-valuetext]="clock(time()) + ' de ' + clock(voice.seconds ?? 0)"
          (input)="seek($event)"
        />
        <span class="text-xs font-bold text-text-primary">{{ clock(playing() || time() ? time() : (voice.seconds ?? 0)) }}</span>
      } @else {
        <span class="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-border text-text-primary">
          <app-icon name="mic" [size]="16" />
        </span>
        <span class="min-w-24 flex-1 text-xs text-text-primary">Sin voz. El guion se muestra como texto.</span>
      }
      <ng-content />
      @if (failed()) {
        <p class="w-full text-xs text-text-primary" role="alert">
          <app-icon name="alert-triangle" [size]="12" class="inline-flex align-middle text-error" />
          No pudimos reproducir la voz. Recarga la página e inténtalo de nuevo.
        </p>
      } @else if (voice.state === 'outdated') {
        <p class="w-full text-xs text-text-primary" role="status" data-testid="audio-outdated">
          <app-icon name="alert-triangle" [size]="12" class="inline-flex align-middle text-warning" />
          El guion cambió y esta voz ya no dice lo mismo. Si publicas así, la diapositiva sale sin voz.
        </p>
      }
    </div>
  `,
  styles: `
    .track { accent-color: var(--color-primary); }
  `,
})
export class LearningAudioBarComponent {
  readonly audio = input<SlideAudio | null>(null);
  protected readonly none = NO_AUDIO;
  protected readonly clock = clockLabel;
  protected readonly playing = signal(false);
  protected readonly time = signal(0);
  protected readonly failed = signal(false);
  private readonly player = viewChild<ElementRef<HTMLAudioElement>>('player');

  /** Solo otra voz reinicia el reproductor; escribir en el guion no. */
  private readonly url = computed(() => this.audio()?.url ?? null);

  constructor() {
    effect(() => {
      this.url();
      this.playing.set(false);
      this.time.set(0);
      this.failed.set(false);
    });
  }

  protected onPlay(player: HTMLAudioElement): void {
    if (sounding !== player) stopLearningAudio();
    sounding = player;
    this.playing.set(true);
  }

  protected toggle(): void {
    const player = this.player()?.nativeElement;
    if (!player) return;
    if (player.paused) player.play().catch(() => this.failed.set(true));
    else player.pause();
  }

  protected seek(event: Event): void {
    const player = this.player()?.nativeElement;
    if (!player) return;
    player.currentTime = Number((event.target as HTMLInputElement).value);
    this.time.set(player.currentTime);
  }
}
