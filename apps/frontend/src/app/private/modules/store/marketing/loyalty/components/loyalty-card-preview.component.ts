import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

import { IconComponent } from '../../../../../../shared/components';
import type { IconName } from '../../../../../../shared/components/icon/icons.registry';
import type { LoyaltyDesign } from '../services/loyalty.service';
import { progressText } from '../utils/loyalty-card.util';

const SAMPLE_STAMPS = 3;
const ONE_ROW = 10;

/** The card as the customer sees it, with sample progress. The colors are the ones of the store. */
@Component({
  selector: 'app-loyalty-card-preview',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IconComponent],
  host: { class: 'block' },
  template: `
    @let look = design();
    <div
      class="mx-auto w-full max-w-sm space-y-4 rounded-2xl p-4"
      role="img"
      [attr.aria-label]="summary()"
      [style.background-color]="look.bg_color"
      [style.color]="look.fg_color"
      data-testid="loyalty-preview"
    >
      <div class="flex items-center gap-3">
        @if (logoUrl(); as logo) {
          <img [src]="logo" alt="" class="h-10 w-10 shrink-0 rounded-md object-contain" style="background: #fff" />
        }
        <p class="min-w-0 flex-1 truncate text-sm font-bold">{{ storeName() }}</p>
        <p class="max-w-[50%] truncate text-xs">{{ look.card_title || 'Tarjeta de fidelidad' }}</p>
      </div>

      <div>
        <div class="mb-2 flex items-end justify-between gap-3">
          <span class="text-xs">Tus sellos</span>
          <span class="text-xl font-bold">{{ progress() }}</span>
        </div>
        <div class="grid gap-1.5" [style.grid-template-columns]="columns()">
          @for (filled of stamps(); track $index) {
            <span
              class="flex aspect-square w-full max-w-8 items-center justify-center rounded-full border"
              [class.border-dashed]="!filled"
              [style.border-color]="filled ? look.accent_color : look.fg_color"
              [style.background-color]="filled ? look.accent_color : 'transparent'"
              [style.color]="look.bg_color"
            >
              @if (filled) {
                <app-icon [name]="icon()" [size]="14" />
              }
            </span>
          }
        </div>
      </div>

      <div class="flex items-end justify-between gap-3">
        <div class="min-w-0">
          <p class="text-xs">Tu premio</p>
          <p class="break-words text-sm font-bold">{{ reward() }}</p>
        </div>
        <div class="shrink-0 text-right">
          <p class="text-xs">Cliente</p>
          <p class="text-sm font-bold">Laura G.</p>
        </div>
      </div>

      <!-- Always black on white, also in the dark theme: that is how the phone reads it. -->
      <div class="mx-auto flex w-fit rounded-xl p-3" style="background: #fff; color: #000">
        <app-icon name="qr-code" [size]="88" />
      </div>
    </div>
  `,
})
export class LoyaltyCardPreviewComponent {
  readonly design = input.required<LoyaltyDesign>();
  readonly storeName = input.required<string>();
  readonly logoUrl = input<string | null>(null);
  readonly required = input.required<number>();
  readonly reward = input.required<string>();

  protected readonly icon = computed(() => this.design().icon as IconName);
  private readonly earned = computed(() => Math.min(SAMPLE_STAMPS, this.required() - 1));
  protected readonly progress = computed(() => progressText(this.earned(), this.required()));
  protected readonly stamps = computed(() =>
    Array.from({ length: this.required() }, (_, index) => index < this.earned()),
  );
  /** More than ten stamps go in two rows. */
  protected readonly columns = computed(() => {
    const total = this.required();
    return `repeat(${total > ONE_ROW ? Math.ceil(total / 2) : total}, minmax(0, 1fr))`;
  });
  protected readonly summary = computed(
    () =>
      `Vista previa de la tarjeta de ${this.storeName()}: ${this.progress()} sellos. Premio: ${this.reward()}`,
  );
}
