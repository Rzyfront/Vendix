import { Component, input } from '@angular/core';

import { DismissibleBannerComponent } from '../../../../../../shared/components/dismissible-banner/dismissible-banner.component';

export const INCOMPLETE_COST_BANNER_ID = 'dashboard-incomplete-cost';
export const INCOMPLETE_COST_TITLE = 'Ganancia sobreestimada';

/**
 * Store dashboard notice: some sold units have no registered cost, so the
 * profit shown is overestimated. Built on `app-dismissible-banner` so it
 * keeps the 60px resting cap on phones (full text behind "Ver más").
 *
 * QUI-1286: the X opens the shared close modal. "Remind me later" uses the
 * notice text as version (new numbers show it again once the snooze ends);
 * "No volver a mostrar" uses a stable version, so it is definitive.
 */
@Component({
  selector: 'app-incomplete-cost-notice',
  standalone: true,
  imports: [DismissibleBannerComponent],
  template: `
    <app-dismissible-banner
      [bannerId]="bannerId"
      [version]="text()"
      [title]="title"
      [detail]="text()"
      icon="alert-triangle"
      tone="warning"
      role="status"
      foreverVersion=""
      closeLabel="Ocultar aviso de ganancia sobreestimada"
    />
  `,
  styles: [
    `
      :host {
        display: block;
        border-radius: 0.5rem;
        overflow: hidden;
      }
    `,
  ],
})
export class IncompleteCostNoticeComponent {
  readonly bannerId = INCOMPLETE_COST_BANNER_ID;
  readonly title = INCOMPLETE_COST_TITLE;
  /** Full explanation (`buildIncompleteCostText`). */
  readonly text = input.required<string>();
}
