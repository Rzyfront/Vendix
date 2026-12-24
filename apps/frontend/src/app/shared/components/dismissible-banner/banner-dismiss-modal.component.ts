import { Component, computed, effect, input, model, output, signal } from '@angular/core';

import { ModalComponent } from '../modal/modal.component';
import { ButtonComponent } from '../button/button.component';
import { BANNER_REMIND_OPTIONS, DAY_MS } from './banner-dismiss.service';

/** What the user chose when closing a banner. */
export type BannerDismissChoice =
  | { kind: 'snooze'; ms: number }
  | { kind: 'forever' };

export const BANNER_DISMISS_MODAL_TITLE = '¿Cuándo quieres que te lo recordemos?';

let nextModalId = 0;

/**
 * QUI-1286 · Small modal opened by the X of every informative banner:
 * "remind me later" options (tomorrow, in a week, in a month) and, when the
 * banner allows it, a "No volver a mostrar" checkbox.
 *
 * - `maxSnoozeMs` caps the options (legal-obligation notices: 15 days); the
 *   cap itself is offered when it is not one of the standard options.
 * - Escape or a tap outside closes it WITHOUT hiding the banner (no output).
 * - Native radios inside a `fieldset`/`legend` and a native checkbox: keyboard
 *   and screen reader friendly; `app-modal` traps and restores focus.
 */
@Component({
  selector: 'app-banner-dismiss-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="title"
      [subtitle]="bannerTitle()"
      size="sm"
      [closeOnBackdrop]="true"
      [closeOnEscape]="true"
    >
      <div class="flex flex-col gap-3" data-testid="banner-dismiss-modal">
        <fieldset class="m-0 flex flex-col gap-1 border-0 p-0" [disabled]="forever()">
          <legend class="mb-1 text-sm font-semibold text-text-primary">Recordármelo</legend>
          @for (option of options(); track option.ms) {
            <label
              class="flex min-h-10 cursor-pointer items-center gap-2 rounded-lg px-2 text-sm text-text-primary"
              [class.opacity-50]="forever()"
            >
              <input
                type="radio"
                [name]="radioName"
                [value]="option.ms"
                [checked]="selectedMs() === option.ms"
                (change)="selectedMs.set(option.ms)"
              />
              {{ option.label }}
            </label>
          }
        </fieldset>

        @if (allowForever()) {
          <label
            class="flex min-h-10 cursor-pointer items-center gap-2 rounded-lg px-2 text-sm font-medium text-text-primary"
          >
            <input
              type="checkbox"
              data-testid="banner-dismiss-forever"
              [checked]="forever()"
              (change)="onForeverChange($event)"
            />
            No volver a mostrar
          </label>
        } @else {
          <p class="m-0 text-xs text-text-secondary" data-testid="banner-dismiss-required-note">
            Es una obligación: puedes posponer este aviso hasta {{ maxDaysText() }}, pero volverá a
            aparecer.
          </p>
        }
      </div>

      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="cancel()">Cancelar</app-button>
        <app-button variant="primary" (clicked)="confirm()">
          {{ forever() ? 'No volver a mostrar' : 'Ocultar aviso' }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class BannerDismissModalComponent {
  readonly isOpen = model<boolean>(false);
  /** Banner title, shown as subtitle so the user knows what is being hidden. */
  readonly bannerTitle = input<string>('');
  readonly allowForever = input<boolean>(true);
  /** Longest allowed snooze (ms), or null for no cap. */
  readonly maxSnoozeMs = input<number | null>(null);

  /** Emits only on "Ocultar aviso" / "No volver a mostrar". */
  readonly choose = output<BannerDismissChoice>();

  readonly title = BANNER_DISMISS_MODAL_TITLE;
  readonly radioName = `banner-dismiss-remind-${++nextModalId}`;

  readonly options = computed(() => {
    const max = this.maxSnoozeMs();
    if (max === null) return [...BANNER_REMIND_OPTIONS];
    const allowed = BANNER_REMIND_OPTIONS.filter((option) => option.ms <= max);
    if (!allowed.some((option) => option.ms === max)) {
      allowed.push({ label: `En ${this.days(max)} días`, ms: max });
    }
    return allowed;
  });

  readonly maxDaysText = computed(() => {
    const max = this.maxSnoozeMs();
    if (max === null) return 'un mes';
    const days = this.days(max);
    return days === 1 ? '1 día' : `${days} días`;
  });

  readonly selectedMs = signal<number>(7 * DAY_MS);
  readonly forever = signal(false);

  constructor() {
    // Every opening starts from the default choice ("En una semana", or the
    // closest allowed one) with the checkbox unchecked.
    effect(() => {
      if (!this.isOpen()) return;
      const options = this.options();
      const week = options.find((option) => option.ms === 7 * DAY_MS);
      this.selectedMs.set((week ?? options[0]).ms);
      this.forever.set(false);
    });
  }

  onForeverChange(event: Event): void {
    this.forever.set((event.target as HTMLInputElement).checked);
  }

  confirm(): void {
    const choice: BannerDismissChoice =
      this.forever() && this.allowForever()
        ? { kind: 'forever' }
        : { kind: 'snooze', ms: this.clamp(this.selectedMs()) };
    this.isOpen.set(false);
    this.choose.emit(choice);
  }

  cancel(): void {
    this.isOpen.set(false);
  }

  private clamp(ms: number): number {
    const max = this.maxSnoozeMs();
    return max === null ? ms : Math.min(ms, max);
  }

  private days(ms: number): number {
    return Math.round(ms / DAY_MS);
  }
}
