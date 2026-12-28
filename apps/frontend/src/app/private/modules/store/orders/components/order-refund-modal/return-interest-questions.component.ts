import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { NgClass } from '@angular/common';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency';
import type {
  InterestOwedAnswer,
  InterestPaidAnswer,
  InterestSeen,
} from '../../interfaces/order.interface';
import { OPTION } from './return-decision-step.component';

/** `refund` y `forgive` favorecen al cliente; `keep` deja los intereses como están. */
export interface InterestAnswer {
  owed?: InterestOwedAnswer;
  paid?: InterestPaidAnswer;
}

/**
 * QUI-1398 — intereses de una venta a crédito que se devuelve. Cada pregunta sale solo
 * si aplica y nada viene marcado. Los montos los calcula el servidor.
 */
@Component({
  selector: 'app-return-interest-questions',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgClass, ButtonComponent, IconComponent, CurrencyPipe],
  host: { class: 'block space-y-3 min-w-0' },
  template: `
    @if (error()) {
      <div
        class="p-3 rounded-xl bg-error/10 border border-error/25 text-sm text-error flex flex-wrap items-center justify-between gap-2"
        role="alert"
      >
        <span class="min-w-0 break-words">{{ error() }}</span>
        <app-button variant="outline" size="sm" (clicked)="retry.emit()">Reintentar</app-button>
      </div>
    } @else if (!amounts()) {
      <div class="flex items-center gap-2 py-2 text-sm text-text-secondary" role="status">
        <app-icon name="loader-2" [size]="16" [spin]="true" class="text-primary flex-shrink-0" />
        <span>Revisando los intereses de la venta…</span>
      </div>
    } @else {
      @for (question of questions(); track question.key) {
        <div [attr.data-testid]="'return-interest-' + question.key">
          <p class="text-xs font-semibold text-text-secondary mb-2">
            {{ question.label }}: <strong class="text-text-primary tabular-nums">{{ question.amount | currency }}</strong>
          </p>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2" role="radiogroup" [attr.aria-label]="question.label">
            @for (choice of question.choices; track choice.value) {
              @let chosen = question.answer === choice.value;
              <button
                type="button"
                role="radio"
                [attr.aria-checked]="chosen"
                [attr.data-testid]="'return-interest-' + question.key + '-' + choice.value"
                (click)="answer.emit(choice.patch)"
                [class]="option + ' min-h-11 px-3 flex items-center gap-2 text-sm font-semibold'"
                [ngClass]="chosen
                  ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
                  : 'border-border bg-surface text-text-primary hover:border-text-secondary'"
              >
                <span class="min-w-0 flex-1">{{ choice.label }}</span>
                @if (chosen) {
                  <app-icon name="check" [size]="16" class="flex-shrink-0" />
                }
              </button>
            }
          </div>
        </div>
      }
    }
  `,
})
export class ReturnInterestQuestionsComponent {
  /** `null` mientras el servidor los calcula. */
  readonly amounts = input<InterestSeen | null>(null);
  readonly error = input<string | null>(null);
  readonly owed = input<InterestOwedAnswer | null>(null);
  readonly paid = input<InterestPaidAnswer | null>(null);

  readonly answer = output<InterestAnswer>();
  readonly retry = output<void>();

  readonly option = OPTION;

  readonly questions = computed(() => {
    const amounts = this.amounts();
    if (!amounts) return [];
    const all: {
      key: 'owed' | 'paid';
      label: string;
      amount: number;
      answer: string | null;
      choices: { value: string; label: string; patch: InterestAnswer }[];
    }[] = [
      {
        key: 'owed', label: 'Intereses que aún debe', amount: amounts.owed, answer: this.owed(),
        choices: [
          { value: 'forgive', label: 'Quitarlos', patch: { owed: 'forgive' } },
          { value: 'keep', label: 'Que los siga debiendo', patch: { owed: 'keep' } },
        ],
      },
      {
        key: 'paid', label: 'Intereses que ya pagó', amount: amounts.paid, answer: this.paid(),
        choices: [
          { value: 'refund', label: 'Devolverlos', patch: { paid: 'refund' } },
          { value: 'keep', label: 'Que la tienda los conserve', patch: { paid: 'keep' } },
        ],
      },
    ];
    return all.filter((question) => question.amount > 0);
  });
}
