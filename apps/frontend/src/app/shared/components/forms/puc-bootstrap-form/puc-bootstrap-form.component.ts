import { Component, input } from '@angular/core';
import { CommonModule } from '@angular/common';
import { IconComponent } from '../../icon/icon.component';

/**
 * The chart of accounts is bootstrapped only from the Colombian template here.
 * Importing a custom plan belongs to the Importador (CONTRATO-CONTABLE §4b),
 * which consumes `ChartOfAccountsService.importAccounts` in the backend.
 */
export type PucSource = 'default';

export interface PucBootstrapValue {
  source: PucSource;
}

@Component({
  selector: 'app-puc-bootstrap-form',
  standalone: true,
  imports: [CommonModule, IconComponent],
  template: `
    <section class="space-y-2" [class.opacity-60]="disabled()">
      <h3 class="text-sm font-medium text-text-primary mb-2">
        Origen del Plan Único de Cuentas (PUC)
      </h3>
      <div
        class="flex items-start gap-3 p-3 rounded-lg border border-primary bg-primary bg-opacity-5"
      >
        <app-icon name="check-circle" [size]="18" class="text-primary mt-0.5"></app-icon>
        <div>
          <div class="text-sm font-medium text-text-primary">
            Usar plantilla colombiana (PUC estándar)
          </div>
          <div class="text-xs text-text-secondary mt-0.5">
            Carga el catálogo de cuentas según el Plan Único de Cuentas
            colombiano para comerciantes. Recomendado.
          </div>
        </div>
      </div>
    </section>
  `,
})
export class PucBootstrapFormComponent {
  readonly disabled = input<boolean>(false);

  getValue(): PucBootstrapValue {
    return { source: 'default' };
  }

  markAllTouched(): void {
    // Nothing to validate: there is a single, always valid option.
  }
}
