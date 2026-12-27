import { Component, input, output } from '@angular/core';

import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';

/** Botón visible de descarga de un reporte. Va junto a sus filtros. */
@Component({
  selector: 'vendix-export-button',
  standalone: true,
  imports: [ButtonComponent, IconComponent],
  template: `
    <app-button
      variant="outline"
      size="md"
      ariaLabel="Descargar Excel"
      [loading]="loading()"
      [showTextWhileLoading]="true"
      [disabled]="disabled() || loading()"
      (clicked)="export.emit()"
    >
      <app-icon slot="icon" name="download" [size]="16"></app-icon>
      <span class="sm:hidden">Excel</span>
      <span class="hidden sm:inline">Descargar Excel</span>
    </app-button>
  `,
})
export class ExportButtonComponent {
  loading = input<boolean>(false);
  disabled = input<boolean>(false);
  export = output<void>();
}
