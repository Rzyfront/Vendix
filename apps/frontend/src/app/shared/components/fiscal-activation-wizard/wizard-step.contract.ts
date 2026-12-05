import type { Signal } from '@angular/core';

import type { FiscalWizardStepId } from '../../../core/models/fiscal-status.model';

export interface FiscalWizardStepHost {
  readonly stepId: FiscalWizardStepId;
  readonly valid: Signal<boolean>;
  readonly submitting: Signal<boolean>;
  /**
   * F5-R12: lo que no va a funcionar con los datos actuales del paso («El NIT
   * tiene caracteres no válidos»). El asistente lo muestra arriba del paso y
   * deja guardar y avanzar igual. Opcional: un paso sin avisos sigue igual
   * (equivale a `[]`).
   */
  readonly warnings?: Signal<string[]>;
  submit(): Promise<{ ref: Record<string, unknown> } | null>;
}
