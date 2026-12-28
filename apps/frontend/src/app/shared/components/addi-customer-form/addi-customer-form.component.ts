import { ChangeDetectionStrategy, Component, computed, input, model } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ADDI_CUSTOMER_FIELDS,
  AddiCustomer,
  AddiCustomerDraft,
  addiCustomerErrors,
} from '../../utils/addi-customer.util';
import { InputComponent } from '../input/input.component';

/** QUI-1406 · Data Addi asks for; the page keeps the draft and decides when to send it. */
@Component({
  selector: 'app-addi-customer-form',
  standalone: true,
  imports: [FormsModule, InputComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <p class="text-sm text-text-secondary">
      Addi pide estos datos para estudiar tu compra. Deben ser de la persona que va a pagar.
    </p>
    <div class="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
      @for (field of fields; track field.key) {
        <app-input
          [class]="field.key === 'address' ? 'block sm:col-span-2' : 'block'"
          [label]="field.label"
          [type]="field.type"
          [inputMode]="field.numeric ? 'numeric' : 'text'"
          [maxlength]="field.maxlength"
          [required]="true"
          [error]="showErrors() ? errors()[field.key] : undefined"
          [ngModel]="draft()[field.key] ?? ''"
          (ngModelChange)="patch(field.key, $event)"
        />
      }
    </div>
  `,
})
export class AddiCustomerFormComponent {
  readonly draft = model<AddiCustomerDraft>({});
  readonly showErrors = input(false);

  protected readonly fields = ADDI_CUSTOMER_FIELDS;
  protected readonly errors = computed(() => addiCustomerErrors(this.draft()));

  protected patch(key: keyof AddiCustomer, value: string): void {
    this.draft.update((draft) => ({ ...draft, [key]: value }));
  }
}
