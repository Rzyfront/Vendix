import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  VEX_PRESENCE_ICONS,
  VEX_STAGE_WAVE_SHAPE,
  VexVoiceMoment,
  vexPresenceLabel,
  vexWaveBarScale,
} from '../../state/vex-presence.state';

/**
 * QUI-1539 · The big indicator of a spoken turn. Each moment has its own text,
 * icon and color, so nobody has to read small print to know whether they can
 * talk, whether the message arrived or whether Vex is answering.
 *
 * It only draws what it is given: dictation, voice mode and the live
 * conversation (QUI-1540) share it.
 *
 * The label is `aria-hidden`: the status line (`vendix-vex-presence`, always on
 * the page) is the one that announces it. With «reducir movimiento» the waves
 * are not drawn; icon, text, color and time remain.
 */
@Component({
  selector: 'vendix-vex-voice-stage',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="stage flex items-center gap-3 rounded-2xl px-3 py-2.5 min-w-0"
      [attr.data-moment]="moment()"
      data-testid="vex-voice-stage"
    >
      <span
        class="stage-icon w-11 h-11 shrink-0 rounded-full grid place-items-center"
        aria-hidden="true"
      >
        <app-icon [name]="icon()" [size]="22" [spin]="moment() === 'preparing_mic'" />
      </span>
      <div class="flex-1 min-w-0">
        <div class="flex items-center justify-between gap-2">
          <span
            class="min-w-0 text-base sm:text-lg leading-tight font-bold text-text-primary"
            aria-hidden="true"
            data-testid="vex-voice-stage-label"
            >{{ label() }}</span
          >
          @if (moment() === 'listening_voice') {
            <span
              class="shrink-0 text-base font-bold tabular-nums text-text-primary"
              aria-hidden="true"
              data-testid="vex-voice-stage-time"
              >{{ elapsed() }}</span
            >
          }
        </div>
        @if (moment() === 'listening_voice' || moment() === 'live_ready') {
          <span class="stage-wave" aria-hidden="true" data-testid="vex-voice-stage-wave">
            @for (scale of bars(); track $index) {
              <i
                [class.generic]="scale === null"
                [style.transform]="scale === null ? null : 'scaleY(' + scale + ')'"
              ></i>
            }
          </span>
        }
        <p class="text-xs text-text-secondary" data-testid="vex-voice-stage-hint">{{ hint() }}</p>
      </div>
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
        min-width: 0;
      }

      .stage {
        --tone: var(--color-text-secondary-rgb);
        background: rgba(var(--tone), 0.12);
        border: 1px solid rgba(var(--tone), 0.45);
      }
      /* Both are an open microphone; icon, text and time tell them apart. */
      .stage[data-moment='live_ready'],
      .stage[data-moment='listening_voice'] {
        --tone: var(--color-error-rgb);
      }
      .stage[data-moment='transcribing'] {
        --tone: var(--color-info-rgb);
      }
      .stage[data-moment='received'] {
        --tone: var(--color-success-rgb);
      }
      .stage[data-moment='thinking'] {
        --tone: var(--color-gaming-rgb);
      }
      /* Not the brand color: with a green brand it would match «received». */
      .stage[data-moment='speaking'] {
        --tone: var(--color-royal-rgb);
      }

      /* Mixed with the text color: readable on light and on dark screens. */
      .stage-icon {
        background: rgba(var(--tone), 0.2);
        color: color-mix(in srgb, rgb(var(--tone)) 65%, var(--color-text-primary));
      }

      .stage-wave {
        display: flex;
        align-items: center;
        justify-content: space-between;
        height: 2rem;
        margin: 0.25rem 0;
      }
      .stage-wave i {
        width: 0.25rem;
        height: 100%;
        border-radius: var(--radius-pill);
        background: rgb(var(--tone));
        transform: scaleY(0.15);
        transition: transform 80ms linear;
      }
      /* Only where the browser cannot measure the volume. */
      .stage-wave i.generic {
        animation: stage-wave-move 0.9s ease-in-out infinite;
      }
      .stage-wave i.generic:nth-child(2n) {
        animation-delay: -0.3s;
      }
      .stage-wave i.generic:nth-child(3n) {
        animation-delay: -0.6s;
      }

      @keyframes stage-wave-move {
        50% {
          transform: scaleY(0.8);
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .stage-wave {
          display: none;
        }
      }
    `,
  ],
})
export class VexVoiceStageComponent {
  readonly moment = input.required<VexVoiceMoment>();
  readonly hint = input('');
  /** Microphone volume (0..1); `null` when the browser cannot measure it. */
  readonly level = input<number | null>(null);
  /** `mm:ss` of the recording. */
  readonly elapsed = input('00:00');
  readonly reading_aloud = input(false);

  protected readonly icon = computed(() => VEX_PRESENCE_ICONS[this.moment()]);
  protected readonly label = computed(() =>
    vexPresenceLabel(this.moment(), this.reading_aloud()),
  );
  protected readonly bars = computed<(number | null)[]>(() => {
    const level = this.level();
    return VEX_STAGE_WAVE_SHAPE.map((weight) =>
      level === null ? null : vexWaveBarScale(level, weight),
    );
  });
}
