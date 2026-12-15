import { ChangeDetectionStrategy, Component } from '@angular/core';

import { CardComponent } from '../../../../../../shared/components/card/card.component';
import { EmptyStateComponent } from '../../../../../../shared/components/empty-state/empty-state.component';

/**
 * «Nueva importación» tab placeholder (T0.2). The upload flow replaces it in
 * f1-11; until then the tab only explains what is coming.
 */
@Component({
  selector: 'app-new-import-placeholder',
  standalone: true,
  imports: [CardComponent, EmptyStateComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-card [responsive]="true" class="mt-4 block">
      <app-empty-state
        icon="upload"
        title="Importador en preparación"
        description="Muy pronto podrás subir aquí tus hojas de cálculo, CSV, JSON y textos para cargarlos a la tienda en un solo lugar. Mientras tanto, sigue usando el botón Importar de cada módulo."
        [showActionButton]="false"
      ></app-empty-state>
    </app-card>
  `,
  styles: [`:host { display: block; width: 100%; }`],
})
export class NewImportPlaceholderComponent {}
