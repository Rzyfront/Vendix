import { Component } from '@angular/core';
import { IconComponent } from '../../../../../../shared/components';

/**
 * «Automático» badge of an email the system sent on its own (QUI-1198): one
 * look for the thread, the detail, «Correos enviados» and the customer profile.
 */
@Component({
  selector: 'app-crm-automatic-badge',
  standalone: true,
  imports: [IconComponent],
  template: `
    <span
      class="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 text-xs font-semibold text-text-secondary"
      title="Lo envió el sistema, no una persona del equipo"
    >
      <app-icon name="bot" [size]="12"></app-icon>
      Automático
    </span>
  `,
})
export class CrmAutomaticBadgeComponent {}
