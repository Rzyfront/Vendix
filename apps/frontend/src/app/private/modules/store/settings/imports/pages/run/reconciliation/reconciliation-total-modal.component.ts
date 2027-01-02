import { ChangeDetectionStrategy, Component, DestroyRef, inject, input, linkedSignal, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';

import { ButtonComponent } from '../../../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../../../shared/components/input/input.component';
import { ModalComponent } from '../../../../../../../../shared/components/modal/modal.component';
import { ImportReconciliationApi, type ReconciliationLine, type ReconciliationReport } from '../../../services/reconciliation.api';
import { archiveErrorText } from '../../archive/archive-error';
import { IMPORT_RECONCILIATION_COPY } from './reconciliation.copy';

/** What a number of the browser keeps exact, cents included. */
const AMOUNT = /^-?\d{1,13}(\.\d{1,2})?$/;
/** «12,375 kg»: units have more decimals than money. */
const UNITS = /^\d{1,9}(\.\d{1,6})?$/;
/** Products and customers: a whole number, as the server asks. */
const COUNT = /^\d{1,9}$/;
const COUNT_LINES: readonly string[] = ['products', 'customers'];

/** «12.375» and «12.375,5» as the report writes them: the dot is of the thousands. «12.5» and «0.375» can only be decimals. */
const figureOf = (typed: string): string => (/^[1-9]\d{0,2}(\.\d{3})+(,\d+)?$/.test(typed) ? typed.replace(/\./g, '') : typed).replace(',', '.');

/** The total the person reads in the previous system: nobody else can say it. */
@Component({
  selector: 'app-import-reconciliation-total-modal',
  standalone: true,
  imports: [ButtonComponent, FormsModule, InputComponent, ModalComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal [isOpen]="true" size="sm" [title]="copy.totalTitle(line().label)" (isOpenChange)="onOpenChange($event)">
      <form id="reconciliation-total" class="flex flex-col gap-3" (ngSubmit)="save()">
        <p class="text-sm text-text-secondary">{{ copy.totalHint }}</p>
        @if (line().money) {
          <app-input
            name="amount"
            [currency]="true"
            [currencyDecimals]="2"
            [allowNegative]="true"
            [label]="copy.totalLabel"
            [error]="problem() || undefined"
            [ngModel]="amount()"
            (ngModelChange)="write($event)"
          />
        } @else {
          <app-input
            name="amount"
            inputMode="decimal"
            [label]="copy.totalLabel"
            [error]="problem() || undefined"
            [ngModel]="amount()"
            (ngModelChange)="write($event)"
          />
        }
      </form>
      <div slot="footer" class="flex flex-wrap justify-end gap-2">
        @if (line().origin_from === 'person') {
          <app-button variant="ghost" [disabled]="busy()" (clicked)="send(null)">{{ copy.remove }}</app-button>
        }
        <app-button variant="outline" (clicked)="closed.emit()">{{ copy.cancel }}</app-button>
        <app-button type="submit" form="reconciliation-total" variant="primary" [loading]="busy()">{{ copy.save }}</app-button>
      </div>
    </app-modal>
  `,
})
export class ReconciliationTotalModalComponent {
  private readonly api = inject(ImportReconciliationApi);
  private readonly destroyRef = inject(DestroyRef);

  readonly publicId = input.required<string>();
  readonly line = input.required<ReconciliationLine>();
  readonly saved = output<ReconciliationReport>();
  readonly closed = output<void>();

  readonly copy = IMPORT_RECONCILIATION_COPY;
  /** The sum of the rows is not what the other system said: only a total is offered to correct. */
  readonly amount = linkedSignal<unknown>(() => {
    const { origin, origin_from, money } = this.line();
    if (origin === null || (origin_from !== 'person' && origin_from !== 'file_total')) return null;
    return money ? origin : origin.replace('.', ',');
  });
  readonly problem = signal('');
  readonly busy = signal(false);

  write(value: unknown): void {
    this.amount.set(value);
    this.problem.set('');
  }

  save(): void {
    const typed = String(this.amount() ?? '').trim();
    const { key, money } = this.line();
    const text = money ? typed.replace(',', '.') : figureOf(typed);
    const count = COUNT_LINES.includes(key);
    if ((money ? AMOUNT : count ? COUNT : UNITS).test(text)) this.send(text);
    else this.problem.set(money ? this.copy.totalInvalid : count ? this.copy.countInvalid : this.copy.unitsInvalid);
  }

  send(amount: string | null): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.api
      .saveTotal(this.publicId(), this.line().key, amount)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (report) => this.saved.emit(report),
        error: async (error: unknown) => {
          this.problem.set(await archiveErrorText(error, this.copy.totalError));
          this.busy.set(false);
        },
      });
  }

  onOpenChange(open: boolean): void {
    if (!open) this.closed.emit();
  }
}
