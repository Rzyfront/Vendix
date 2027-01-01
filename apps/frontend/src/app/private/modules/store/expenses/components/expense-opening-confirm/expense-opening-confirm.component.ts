import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Store } from '@ngrx/store';

import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { approveExpense, cancelExpense, dismissOpeningQuestion } from '../../state/actions/expenses.actions';
import { selectOpeningQuestion } from '../../state/selectors/expenses.selectors';

/**
 * Como administrador que aprueba un gasto importado de antes de mis saldos
 * iniciales, quiero decidir si lo anulo o continúo, para no contarlo dos veces
 * (u5-41, PERLA-E215C punto 5).
 *
 * Dos salidas y ninguna marcada; cerrarlo deja el gasto pendiente. No usa
 * `DialogService`: su respuesta se puede dar desde el chat, y esta la da la persona.
 */
@Component({
  selector: 'vendix-expense-opening-confirm',
  standalone: true,
  imports: [ModalComponent, ButtonComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (question()) {
      <app-modal [isOpen]="true" size="sm" title="Gasto anterior a tus saldos iniciales" (cancel)="dismiss()">
        <p class="text-sm text-text-primary">{{ message() }}</p>
        <div slot="footer" class="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <app-button variant="outline-danger" (clicked)="voidIt()">Anular el gasto</app-button>
          <app-button variant="primary" (clicked)="proceed()">Continuar y aprobar</app-button>
        </div>
      </app-modal>
    }
  `,
})
export class ExpenseOpeningConfirmComponent {
  private readonly store = inject(Store);
  readonly question = toSignal(this.store.select(selectOpeningQuestion), { initialValue: null });

  readonly message = computed(() => {
    const day = this.question()?.opening_cutoff.split('-').reverse().join('/');
    return `Este gasto es anterior a tus saldos iniciales (corte ${day}). Si ya está incluido, anúlalo. Si no, continúa.`;
  });

  proceed(): void {
    const question = this.question();
    if (question) this.store.dispatch(approveExpense(question));
  }

  voidIt(): void {
    const question = this.question();
    if (question) this.store.dispatch(cancelExpense({ id: question.id }));
  }

  dismiss(): void {
    this.store.dispatch(dismissOpeningQuestion());
  }
}
