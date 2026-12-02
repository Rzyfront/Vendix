import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { IconComponent } from '../../../../../../shared/components';

/**
 * QUI-1090 F1 — one numbered block of the service configuration: title, a one-line
 * summary of what is configured inside, and the block body. Mobile first: a single
 * column that never overflows the screen.
 */
@Component({
  selector: 'app-service-config-block',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  // Custom elements are inline by default: without a block host the parent `space-y-*` margins collapse (S11).
  host: { class: 'block' },
  imports: [IconComponent],
  template: `
    <section
      class="rounded-xl border border-border bg-surface p-3 sm:p-4 space-y-3 min-w-0"
      [attr.id]="blockId() || null"
    >
      <header class="flex items-start gap-3">
        <span
          class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-bold text-primary"
          aria-hidden="true"
        >
          @if (icon()) {
            <app-icon [name]="icon()!" [size]="14"></app-icon>
          } @else {
            {{ step() }}
          }
        </span>
        <div class="min-w-0 flex-1">
          <h3 class="text-sm font-semibold text-text-primary">{{ title() }}</h3>
          @if (summary()) {
            <p class="text-xs text-text-secondary break-words">{{ summary() }}</p>
          }
        </div>
        <ng-content select="[blockBadge]"></ng-content>
      </header>
      <div class="space-y-3 min-w-0">
        <ng-content></ng-content>
      </div>
    </section>
  `,
})
export class ServiceConfigBlockComponent {
  readonly step = input<number | string>('');
  readonly title = input.required<string>();
  /** One line describing what the block currently holds. */
  readonly summary = input<string>('');
  readonly icon = input<string | null>(null);
  readonly blockId = input<string>('');
}
