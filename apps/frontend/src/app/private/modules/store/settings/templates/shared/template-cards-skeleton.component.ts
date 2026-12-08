import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

/** QUI-1199 (S5) · Loading state of the card grid: placeholders with the card's shape. */
@Component({
  selector: 'app-template-cards-skeleton',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4"
      role="status"
      aria-label="Cargando plantillas"
      data-testid="template-cards-skeleton"
    >
      @for (item of items(); track item) {
        <div class="flex animate-pulse flex-col overflow-hidden rounded-2xl border border-border bg-surface">
          <div class="h-36 bg-surface-secondary"></div>
          <div class="space-y-2 p-3">
            <div class="h-4 w-3/4 rounded bg-surface-secondary"></div>
            <div class="h-3 w-1/2 rounded bg-surface-secondary"></div>
            <div class="flex gap-1 pt-1">
              <div class="h-4 w-14 rounded-full bg-surface-secondary"></div>
              <div class="h-4 w-16 rounded-full bg-surface-secondary"></div>
            </div>
          </div>
        </div>
      }
      <span class="sr-only">Cargando plantillas…</span>
    </div>
  `,
})
export class TemplateCardsSkeletonComponent {
  readonly count = input(8);
  protected readonly items = computed(() => Array.from({ length: this.count() }, (_, index) => index));
}
