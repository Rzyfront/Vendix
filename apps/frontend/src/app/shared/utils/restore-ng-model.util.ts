import type { NgModel } from '@angular/forms';

/**
 * Vuelve a escribir en un campo `[ngModel]` el valor real cuando lo tecleado se
 * descartó. Si el dato no cambió, Angular no lo reescribe y el campo se quedaría
 * mostrando lo tecleado. No dispara `(ngModelChange)`.
 */
export function restoreNgModel(field: NgModel, value: unknown): void {
  field.viewModel = value;
  field.control.setValue(value, { emitViewToModelChange: false });
}
