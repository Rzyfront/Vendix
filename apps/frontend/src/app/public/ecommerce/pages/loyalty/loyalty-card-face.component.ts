import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { ColorUtils } from '../../../../core/utils/color.utils';
import { IconComponent } from '../../../../shared/components/icon/icon.component';
import type { LoyaltyProgramView } from './loyalty-public.service';

const HEX = /^#[0-9a-f]{6}$/i;
const ONE_ROW = 10;

/** La cara de la tarjeta, con los colores de la tienda y letra que siempre se lee. */
@Component({
  selector: 'app-loyalty-card-face',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="overflow-hidden rounded-2xl p-4" [style.background]="paint().background" [style.color]="paint().text">
      <header class="flex items-center gap-3">
        @if (program().logo_url; as logo) {
          <img [src]="logo" alt="" class="h-12 w-12 shrink-0 rounded-xl bg-white object-contain" />
        }
        <div class="min-w-0">
          <p class="truncate text-base font-bold">{{ program().store_name }}</p>
          <p class="truncate text-xs">{{ program().title }}</p>
        </div>
      </header>

      <div class="mt-4 flex items-baseline justify-between gap-3">
        <p class="text-xs font-semibold uppercase">{{ label() }}</p>
        <p class="text-xl font-bold tabular-nums" data-testid="stamps">{{ stamps() }} de {{ program().stamps_required }}</p>
      </div>
      <div
        class="mt-2 grid gap-1.5"
        role="img"
        [attr.aria-label]="stamps() + ' de ' + program().stamps_required + ' sellos'"
        [style.grid-template-columns]="columns()"
      >
        @for (filled of circles(); track $index) {
          <span
            class="flex aspect-square items-center justify-center rounded-full border-2"
            data-testid="stamp"
            [style.border-color]="filled ? paint().stamp : paint().text"
            [style.background]="filled ? paint().stamp : 'transparent'"
            [style.color]="paint().check"
          >
            @if (filled) {
              <app-icon name="check" [size]="16" />
            }
          </span>
        }
      </div>

      <ng-content />
    </section>
  `,
})
export class LoyaltyCardFaceComponent {
  readonly program = input.required<LoyaltyProgramView>();
  readonly stamps = input.required<number>();
  readonly label = input('Tus sellos');

  readonly circles = computed(() =>
    Array.from({ length: this.program().stamps_required }, (_, index) => index < this.stamps()),
  );

  /** Más de diez, en dos filas. */
  readonly columns = computed(() => {
    const total = this.program().stamps_required;
    return `repeat(${total > ONE_ROW ? Math.ceil(total / 2) : total}, minmax(0, 2.25rem))`;
  });

  /** Sin color propio usa el de la marca, que ya trae su letra legible. */
  readonly paint = computed(() => {
    const { background, text, accent } = this.program().colors;
    if (!background || !HEX.test(background)) {
      const letter = 'var(--color-text-on-primary)';
      return { background: 'var(--color-primary)', text: letter, stamp: letter, check: 'var(--color-primary)' };
    }
    const letter = ColorUtils.labelOn(background, text && HEX.test(text) ? text : '#FFFFFF');
    const visible = accent && HEX.test(accent) && ColorUtils.contrastRatio(accent, background) >= 3;
    const stamp = visible ? accent : letter;
    return { background, text: letter, stamp, check: ColorUtils.labelOn(stamp, background) };
  });
}
