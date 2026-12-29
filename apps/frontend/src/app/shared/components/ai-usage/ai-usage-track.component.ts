import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

/** The thin line of AI usage. Decorative: the percent is always written next to it. */
@Component({
  selector: 'app-ai-usage-track',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { 'aria-hidden': 'true' },
  template: `<span
    class="fill"
    [class.fill--warning]="level() === 'warning'"
    [class.fill--paused]="level() === 'paused'"
    [style.width.%]="width()"
  ></span>`,
  styles: [
    `
      :host {
        display: block;
        height: 0.1875rem;
        border-radius: 9999px;
        background: color-mix(in srgb, var(--color-text-primary) 14%, transparent);
        overflow: hidden;
      }
      .fill {
        display: block;
        height: 100%;
        border-radius: inherit;
        background: var(--color-primary);
      }
      .fill--warning {
        background: var(--color-warning);
      }
      .fill--paused {
        background: var(--color-error);
      }
    `,
  ],
})
export class AiUsageTrackComponent {
  readonly percent = input.required<number>();
  readonly level = input<'ok' | 'warning' | 'paused'>('ok');

  protected readonly width = computed(() => Math.min(100, Math.max(0, this.percent())));
}
